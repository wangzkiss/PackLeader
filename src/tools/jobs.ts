/**
 * 后台作业管理器：shell 的 background / 超时转后台共用。
 * 作业输出全量落盘（dataDir/jobs/<id>.log），内存只留尾部；
 * job_output 按字节游标增量读，job_kill 杀整棵进程树。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { resolveShell, type ShellSpec } from './shell.ts'

export interface Job {
  id: string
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
  /** 日志文件当前字节数（游标用） */
  bytes: number
  /** 内存尾部（job_list 预览用） */
  tail: string
  /** stderr 尾部（假失败判断用，只保留末尾 8KB） */
  stderr: string
  child?: ChildProcess
  stream?: WriteStream
  /** 完成时回调（host 注入提醒） */
  onDone?: (job: Job) => void
}

const MAX_TAIL = 4000

/** 给界面看的精简快照（不含 child / stream 这类句柄，可 JSON 序列化） */
export interface JobSummary {
  id: string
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

  /** 精简快照：界面/宿主用它画作业条（最近启动的在前） */
  summaries(): JobSummary[] {
    return this.list().map((j) => ({
      id: j.id,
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

  list(): Job[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt)
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id)
  }

  /** 启动一个后台作业；shell 由调用方给（与前台同一套探测结果） */
  start(opts: {
    command: string
    cwd: string
    description?: string
    shell?: ShellSpec
    env?: NodeJS.ProcessEnv
    onDone?: (job: Job) => void
  }): Job {
    const shell = opts.shell ?? resolveShell()
    const id = `job-${++this.seq}-${Date.now().toString(36)}`
    const logPath = join(this.dataDir, 'jobs', `${id}.log`)
    const job: Job = {
      id,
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
    this.notify()
    // 异步建目录再 spawn；失败会把 job 标 error
    void this.spawnJob(job, shell, opts.env)
    return job
  }

  private async spawnJob(job: Job, shell: ShellSpec, env?: NodeJS.ProcessEnv): Promise<void> {
    try {
      await mkdir(join(this.dataDir, 'jobs'), { recursive: true })
      const stream = createWriteStream(job.logPath, { flags: 'a' })
      job.stream = stream
      const child = spawn(shell.file, shell.args(job.command), {
        cwd: job.cwd,
        env: { ...process.env, ...env },
        windowsHide: true,
      })
      job.child = child
      job.pid = child.pid
      const decOut = new StringDecoder('utf8')
      const decErr = new StringDecoder('utf8')
      const push = (s: string, isErr = false) => {
        if (!s) return
        job.bytes += Buffer.byteLength(s, 'utf8')
        job.tail = (job.tail + s).slice(-MAX_TAIL)
        if (isErr) job.stderr = (job.stderr + s).slice(-8000)
        stream.write(s)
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
    if (job.status !== 'running') return
    job.status = status
    job.exitCode = code
    job.endedAt = Date.now()
    job.child = undefined
    job.stream?.end()
    job.stream = undefined
    try {
      job.onDone?.(job)
    } catch {
      /* 回调失败不影响作业本身 */
    }
    this.notify()
  }

  /** 从字节游标读增量输出（最多 maxBytes） */
  async read(job: Job, cursor: number, maxBytes = 30_000): Promise<{ text: string; next: number; done: boolean }> {
    const from = Math.max(0, Math.min(cursor, job.bytes))
    const len = Math.min(maxBytes, job.bytes - from)
    let text = ''
    if (len > 0) {
      const fh = await open(job.logPath, 'r')
      try {
        const buf = Buffer.alloc(len)
        await fh.read(buf, 0, len, from)
        text = buf.toString('utf8')
      } finally {
        await fh.close()
      }
    }
    return { text, next: from + len, done: job.status !== 'running' }
  }

  /** 杀整棵进程树（Windows taskkill /T，POSIX 进程组） */
  kill(id: string): { ok: boolean; message: string } {
    const job = this.jobs.get(id)
    if (!job) return { ok: false, message: `没有这个作业：${id}` }
    if (job.status !== 'running') return { ok: false, message: `作业 ${id} 已结束（${job.status}）` }
    job.status = 'killed'
    this.notify()
    const pid = job.pid
    if (pid) {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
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
    return { ok: true, message: `已终止作业 ${id}（pid ${pid}）` }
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