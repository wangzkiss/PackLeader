/**
 * 后台作业管理器：shell 的 background / 超时转后台共用。
 * 作业输出全量落盘（dataDir/jobs/<id>.log），内存只留尾部；
 * job_output 按字节游标增量读，job_kill 杀整棵进程树。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdir, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { resolveShell, type ShellSpec } from './shell.ts'

export interface Job {
  id: string
  /** 发起这个作业的会话：界面上按会话隔离显示（同一进程里多会话并发跑，不能互相串作业条） */
  sessionId?: string
  /** 仅前台临时执行（未转后台前不在界面作业条和 job_list 中刷屏，正常结束后自动清理） */
  foreground?: boolean
  command: string
  description?: string
  cwd: string
  pid?: number
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  /** running / exited / killed / error */
  status: 'running' | 'exited' | 'killed' | 'error'
  logPath: string
  /** 日志文件当前已入队字节数（游标上限参考） */
  bytes: number
  /** 内存尾部（job_list 预览用） */
  tail: string
  /** stderr 尾部（假失败判断用，只保留末尾 8KB） */
  stderr: string
  child?: ChildProcess
  stream?: WriteStream
  /** 结束时等待写流真正刷盘完成，避免 read() 读到未落盘的半截内容 */
  flushPromise?: Promise<void>
  /** 完成时回调（host 注入提醒；仅真正的后台作业/超时转后台作业设置） */
  onDone?: (job: Job) => void
}

const MAX_TAIL = 4000
/** 单会话最多保留的已结束作业数，超限时自动淘汰最早的已结束作业并删其日志 */
const MAX_FINISHED_PER_SESSION = 30

/**
 * 作业是否属于这个会话。没记会话的老作业算「公共」：只在没传 sessionId 时出现，
 * 免得切到新会话还被上一对话的作业条粘着。
 */
function inSession(j: Job, sessionId?: string): boolean {
  if (!sessionId) return true
  return j.sessionId === sessionId
}

/**
 * 计算 buf[0..len) 末尾完整的 UTF-8 字节长度：
 * 避免按固定 maxBytes 切分时把 2~4 字节多字节字符（如中文/emoji）拦腰截断成「」。
 */
function trimIncompleteUtf8Tail(buf: Buffer, len: number): number {
  if (len <= 0) return 0
  // 最多回看最后 3 个字节寻找最后一个 UTF-8 起始字节
  let start = len - 1
  const minStart = Math.max(0, len - 4)
  while (start > minStart && (buf[start]! & 0xc0) === 0x80) {
    start--
  }
  const lead = buf[start]!
  let expected = 1
  if ((lead & 0x80) === 0x00) expected = 1
  else if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  else return len // 非标准字节，原样交给 utf8 decoder 处理
  const available = len - start
  return available < expected ? start : len
}

/** 给界面看的精简快照（不含 child / stream 这类句柄，可 JSON 序列化） */
export interface JobSummary {
  id: string
  sessionId?: string
  command: string
  description?: string
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  status: Job['status']
  bytes: number
  /** 最近一行输出（预览用） */
  last: string
}

export class JobManager {
  private jobs = new Map<string, Job>()
  private seq = 0

  private dataDir: string
  private onChange?: (jobs: JobSummary[]) => void
  constructor(dataDir: string, onChange?: (jobs: JobSummary[]) => void) {
    this.dataDir = dataDir
    this.onChange = onChange
  }

  /** 精简快照：界面/宿主用它画作业条（最近启动的在前）；给 sessionId 时只算这个会话的；跳过临时前台命令 */
  summaries(sessionId?: string): JobSummary[] {
    return this.list()
      .filter((j) => !j.foreground && inSession(j, sessionId))
      .map((j) => ({
        id: j.id,
        sessionId: j.sessionId,
        command: j.command,
        description: j.description,
        startedAt: j.startedAt,
        endedAt: j.endedAt,
        exitCode: j.exitCode,
        status: j.status,
        bytes: j.bytes,
        last: (j.tail.trim().split('\n').pop() ?? '').slice(0, 160),
      }))
  }

  private notify(): void {
    try {
      this.onChange?.(this.summaries())
    } catch {
      /* 通知失败不影响作业 */
    }
  }

  /** 列出所有可见后台作业（不含未转后台的临时前台命令） */
  list(includeForeground = false): Job[] {
    return [...this.jobs.values()]
      .filter((j) => includeForeground || !j.foreground)
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id)
  }

  /** 向正在运行的后台作业写入标准输入（支持交互式 CLI 确认与输入） */
  writeInput(
    id: string,
    input: string,
    opts: { newline?: boolean; eof?: boolean } = {},
  ): { ok: boolean; message: string } {
    const job = this.jobs.get(id)
    if (!job) return { ok: false, message: `找不到作业 ${id}` }
    if (job.status !== 'running') return { ok: false, message: `作业 ${id} 已处于 ${job.status} 状态，无法写入输入` }
    const stdin = job.child?.stdin
    if (!stdin || !stdin.writable) return { ok: false, message: `作业 ${id} 的标准输入不可写` }
    const payload = opts.newline === false ? input : `${input}\n`
    if (payload) stdin.write(payload, 'utf8')
    if (opts.eof) stdin.end()
    return {
      ok: true,
      message: `已向作业 ${id} 写入 ${Buffer.byteLength(payload, 'utf8')} 字节输入${opts.eof ? '并关闭 stdin' : ''}`,
    }
  }

  /** 把超时未结束的前台命令正式转为后台作业：进入界面作业条并挂上完成提醒回调 */
  promoteToBackground(id: string, onDone?: (job: Job) => void): void {
    const job = this.jobs.get(id)
    if (!job) return
    job.foreground = false
    if (onDone) job.onDone = onDone
    this.notify()
  }

  /** 清理一条已结束的临时前台作业及其日志文件 */
  async remove(id: string): Promise<void> {
    const job = this.jobs.get(id)
    if (!job) return
    if (job.flushPromise) {
      try {
        await job.flushPromise
      } catch {
        /* ignore */
      }
    }
    this.jobs.delete(id)
    try {
      await unlink(job.logPath)
    } catch {
      /* 日志已不在不影响 */
    }
    if (!job.foreground) this.notify()
  }

  /**
   * 进程退出前调用：把所有尚未结束的作业全部同步终止（包含刚被 job-kill 标成 killed 但尚未退出的作业），
   * 避免 taskkill 还没执行完就被外层强杀导致 shell 子进程成孤儿继续跑。
   * 只杀不摘记录——进程马上要退出了，没必要再推一次快照。
   */
  killAll(): number {
    let n = 0
    for (const j of this.list(true)) {
      if (j.endedAt) continue
      if (j.status === 'running') {
        j.status = 'killed'
        n++
      }
      this.terminatePid(j, true)
    }
    return n
  }

  /**
   * 会话被删除时调用：先把它还在跑的作业全部终止，再把记录摘掉。
   * 不然作业进程会成为孤儿继续跑，而界面上再也看不到它、点不到「终止」。
   */
  async killSession(sessionId: string): Promise<number> {
    let n = 0
    for (const j of this.list(true)) {
      if (j.sessionId !== sessionId) continue
      if (j.status === 'running') {
        this.kill(j.id)
        n++
      }
    }
    n += await this.clear(sessionId)
    return n
  }

  /**
   * 把已结束的作业从列表里摘掉（界面上的「清除」/ 单条关闭）。
   * 还在跑的不会被摘掉——除非先 kill（界面终止按钮）。日志文件一并删掉。
   */
  async clear(sessionId?: string, ids?: string[]): Promise<number> {
    const pick = (j: Job): boolean => {
      if (j.status === 'running') return false
      if (ids && ids.length) return ids.includes(j.id)
      return inSession(j, sessionId)
    }
    const doomed = this.list(true).filter(pick)
    if (!doomed.length) return 0
    for (const j of doomed) {
      this.jobs.delete(j.id)
      if (j.flushPromise) {
        try {
          await j.flushPromise
        } catch {
          /* ignore */
        }
      }
      try {
        await unlink(j.logPath)
      } catch {
        /* 日志已不在不影响 */
      }
    }
    this.notify()
    return doomed.length
  }

  /** 启动一个后台作业；shell 由调用方给（与前台同一套探测结果） */
  start(opts: {
    command: string
    cwd: string
    description?: string
    sessionId?: string
    foreground?: boolean
    shell?: ShellSpec
    env?: NodeJS.ProcessEnv
    onDone?: (job: Job) => void
  }): Job {
    const shell = opts.shell ?? resolveShell()
    const id = `job-${++this.seq}-${Date.now().toString(36)}`
    const logPath = join(this.dataDir, 'jobs', `${id}.log`)
    const job: Job = {
      id,
      sessionId: opts.sessionId,
      foreground: opts.foreground,
      command: opts.command,
      description: opts.description,
      cwd: opts.cwd,
      startedAt: Date.now(),
      status: 'running',
      logPath,
      bytes: 0,
      tail: '',
      stderr: '',
      onDone: opts.onDone,
    }
    this.jobs.set(id, job)
    if (!job.foreground) this.notify()
    // 异步建目录再 spawn；失败会把 job 标 error
    void this.spawnJob(job, shell, opts.env)
    return job
  }

  private async spawnJob(job: Job, shell: ShellSpec, env?: NodeJS.ProcessEnv): Promise<void> {
    try {
      await mkdir(join(this.dataDir, 'jobs'), { recursive: true })
      // 若在 mkdir 期间已被 kill() 取消，绝不再启动子进程（避免杀不掉的僵尸进程）
      if (job.status === 'killed') {
        this.finish(job, 'killed', null)
        return
      }
      const stream = createWriteStream(job.logPath, { flags: 'a' })
      let streamBroken = false
      stream.on('error', () => {
        streamBroken = true
      })
      job.stream = stream
      const child = spawn(shell.file, shell.args(job.command), {
        cwd: job.cwd,
        env: { ...process.env, ...env },
        windowsHide: true,
        // POSIX 下开独立进程组，确保 process.kill(-pid, 'SIGKILL') 能杀掉整棵进程树
        detached: process.platform !== 'win32',
      })
      job.child = child
      job.pid = child.pid
      const decOut = new StringDecoder('utf8')
      const decErr = new StringDecoder('utf8')
      const push = (s: string, isErr = false) => {
        if (!s) return
        const buf = Buffer.from(s, 'utf8')
        job.bytes += buf.length
        job.tail = (job.tail + s).slice(-MAX_TAIL)
        if (isErr) job.stderr = (job.stderr + s).slice(-8000)
        if (!streamBroken && !stream.destroyed && stream.writable) stream.write(buf)
      }
      child.stdout?.on('data', (d: Buffer) => push(decOut.write(d)))
      child.stderr?.on('data', (d: Buffer) => push(decErr.write(d), true))
      child.on('error', (e) => {
        push(`\n[启动失败] ${e.message}\n`)
        this.finish(job, 'error', null)
      })
      child.on('close', (code) => {
        push(decOut.end() + decErr.end())
        this.finish(job, job.status === 'killed' ? 'killed' : 'exited', code)
      })
    } catch (e) {
      job.tail = `[启动失败] ${(e as Error).message}`
      this.finish(job, 'error', null)
    }
  }

  private finish(job: Job, status: Job['status'], code: number | null): void {
    // 幂等守卫用 endedAt（不是 status）：kill() 会先把 status 标成 killed，
    // 那样 close 回调再进来时如果按 status 判断就会提前返回，写流永远关不掉。
    if (job.endedAt) return
    job.status = status
    job.exitCode = code
    job.endedAt = Date.now()
    job.child = undefined
    const stream = job.stream
    job.stream = undefined
    if (stream) {
      job.flushPromise = new Promise<void>((resolve) => {
        if (stream.writableFinished || stream.destroyed) {
          resolve()
          return
        }
        stream.once('finish', resolve)
        stream.once('close', resolve)
        stream.once('error', () => resolve())
        stream.end()
      })
    }
    try {
      // 主动 kill 终止的作业不再发「后台作业完成」提醒，减少无效插话噪音
      if (!job.foreground && status !== 'killed') job.onDone?.(job)
    } catch {
      /* 回调失败不影响作业本身 */
    }
    if (!job.foreground) {
      this.evictOldFinished(job.sessionId)
      this.notify()
    }
  }

  /** 按会话淘汰超出上限的最早已完成作业并异步删其日志 */
  private evictOldFinished(sessionId?: string): void {
    const finished = [...this.jobs.values()]
      .filter((j) => !j.foreground && j.status !== 'running' && j.sessionId === sessionId)
      .sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt))
    const excess = finished.length - MAX_FINISHED_PER_SESSION
    if (excess <= 0) return
    for (let i = 0; i < excess; i++) {
      const doomed = finished[i]!
      this.jobs.delete(doomed.id)
      void unlink(doomed.logPath).catch(() => {})
    }
  }

  /** 从字节游标读增量输出（最多 maxBytes；尊重实际 bytesRead 并在 UTF-8 字符边界收尾） */
  async read(job: Job, cursor: number, maxBytes = 30_000): Promise<{ text: string; next: number; done: boolean }> {
    if (job.endedAt && job.flushPromise) {
      await job.flushPromise
    }
    const from = Math.max(0, Math.min(cursor, job.bytes))
    const want = Math.min(maxBytes, job.bytes - from)
    let text = ''
    let readBytes = 0
    if (want > 0) {
      try {
        const fh = await open(job.logPath, 'r')
        try {
          const buf = Buffer.alloc(want)
          const res = await fh.read(buf, 0, want, from)
          let valid = res.bytesRead
          // 若受 maxBytes 截断且后面还有字节，回退到完整的 UTF-8 字符边界，避免把中文切碎成「」
          if (valid > 0 && valid === want && from + valid < job.bytes) {
            const aligned = trimIncompleteUtf8Tail(buf, valid)
            if (aligned > 0) valid = aligned
          }
          readBytes = valid
          if (valid > 0) text = buf.subarray(0, valid).toString('utf8')
        } finally {
          await fh.close()
        }
      } catch (e) {
        // 文件尚未由异步 spawnJob 创建或已被清理时，按暂无可读字节处理
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
    }
    const next = from + readBytes
    const done = job.status !== 'running' && next >= job.bytes
    return { text, next, done }
  }

  private terminatePid(job: Job, sync: boolean): void {
    const pid = job.pid
    if (!pid) return
    if (process.platform === 'win32') {
      if (sync) {
        try {
          spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 2_000,
          })
          return
        } catch {
          /* 回退 child.kill */
        }
      } else {
        try {
          const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          })
          killer.on('error', () => undefined)
          return
        } catch {
          /* 回退 child.kill */
        }
      }
      try {
        job.child?.kill()
      } catch {
        /* 已退出 */
      }
    } else {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          job.child?.kill('SIGKILL')
        } catch {
          /* 已退出 */
        }
      }
    }
  }

  /** 杀整棵进程树（Windows taskkill /T，POSIX 进程组） */
  kill(id: string): { ok: boolean; message: string } {
    const job = this.jobs.get(id)
    if (!job) return { ok: false, message: `没有这个作业：${id}` }
    if (job.status !== 'running') return { ok: false, message: `作业 ${id} 已结束（${job.status}）` }
    job.status = 'killed'
    if (!job.foreground) this.notify()
    this.terminatePid(job, false)
    const pid = job.pid
    return { ok: true, message: `已终止作业 ${id}${pid ? `（pid ${pid}）` : ''}` }
  }

  /** 等作业结束或超时；返回时带上从 cursor 起的增量 */
  async wait(job: Job, cursor: number, timeoutMs: number): Promise<{ text: string; next: number; done: boolean }> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const r = await this.read(job, cursor)
      if (r.done || r.text || Date.now() >= deadline) return r
      await new Promise((res) => setTimeout(res, 300))
    }
  }
}
