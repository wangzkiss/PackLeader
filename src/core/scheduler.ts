// 轻量零依赖 Cron 定时任务调度器（Schedule）：
//   - 标准 5 字段 Cron 解析器（分 时 日 月 周），支持 `*`、`*/n`、`a-b`、`a,b,c`；
//   - 任务清单持久化在 `<dataDir>/schedules.json`，配合桌面托盘常驻进程实现定期巡检/日报/监控。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export type ScheduledTaskMode = 'read-only' | 'full' | 'guarded'

export interface ScheduledTask {
  id: string
  name: string
  // 标准 5 字段 Cron 表达式，如 "0 9 * * 1-5" 或 "*/30 * * * *"
  cron: string
  prompt: string
  cwd: string
  /** 执行权限档：默认 read-only（安全巡检不卡审批）；信任任务可显式设为 full */
  mode?: ScheduledTaskMode
  /** 可选：触发生成的会话自动归属到该分组 */
  group?: string
  /** 可选：指定执行模型（留空使用全局默认模型） */
  model?: string
  /** 可选：与 model 配套的供应商 id，避免同名模型跨供应商二义（缺省按 model 名到各家里找） */
  providerId?: string
  /** 可选：有效期截止时间戳（毫秒），留空表示长期有效 */
  expiresAt?: number
  /** 该定时任务绑定的持久会话 ID：每次触发都在同一条对话里追加新一轮，避免侧栏产生重复会话 */
  sessionId?: string
  enabled: boolean
  lastRunAt?: number
  createdAt: number
}

function matchCronField(field: string, value: number, min: number, max: number): boolean {
  const parts = field.trim().split(',')
  for (const raw of parts) {
    const part = raw.trim()
    if (!part) continue
    if (part === '*') return true
    const stepMatch = /^(\*|\d+-\d+)\/(\d+)$/.exec(part)
    if (stepMatch) {
      const rangeStr = stepMatch[1]!
      const step = Number(stepMatch[2])
      if (!Number.isInteger(step) || step <= 0) continue
      let start = min
      let end = max
      if (rangeStr !== '*') {
        const [a, b] = rangeStr.split('-').map(Number)
        if (!Number.isInteger(a) || !Number.isInteger(b)) continue
        start = a!
        end = b!
      }
      if (value >= start && value <= end && (value - start) % step === 0) return true
      continue
    }
    if (part.includes('-')) {
      const [a, b] = part.split('-').map(Number)
      if (Number.isInteger(a) && Number.isInteger(b) && value >= a! && value <= b!) return true
      continue
    }
    const num = Number(part)
    if (Number.isInteger(num) && num === value) return true
  }
  return false
}

/**
 * 判断指定时间是否命中 5 字段 Cron 表达式（按本地时间：分 时 日 月 周）。
 * 遵循标准 POSIX/Vixie Cron 语义：当「日(dom)」与「周(dow)」均非 `*` 时为 OR 关系
 * （例如 `0 9 1 * 1` 表示每月 1 号或每周一 09:00 触发）；仅限定其中一个时为 AND 关系。
 */
export function matchesCron(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return false
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string]
  const minute = date.getMinutes()
  const hour = date.getHours()
  const dom = date.getDate()
  const month = date.getMonth() + 1
  const dow = date.getDay() // 0=周日 .. 6=周六
  if (!matchCronField(minF, minute, 0, 59)) return false
  if (!matchCronField(hourF, hour, 0, 23)) return false
  if (!matchCronField(monF, month, 1, 12)) return false
  const domRestricted = domF.trim() !== '*'
  const dowRestricted = dowF.trim() !== '*'
  const domMatch = matchCronField(domF, dom, 1, 31)
  const dowMatch = matchCronField(dowF, dow, 0, 6) || (dow === 0 && matchCronField(dowF, 7, 0, 7))
  if (domRestricted && dowRestricted) return domMatch || dowMatch
  return domMatch && dowMatch
}

export class TaskScheduler {
  readonly file: string
  private tasks: ScheduledTask[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly onTrigger?: (task: ScheduledTask) => Promise<void> | void

  constructor(dataDir: string, onTrigger?: (task: ScheduledTask) => Promise<void> | void) {
    this.file = join(dataDir, 'schedules.json')
    this.onTrigger = onTrigger
  }

  async load(): Promise<ScheduledTask[]> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as ScheduledTask[]
      this.tasks = Array.isArray(raw) ? raw.filter((t) => t && typeof t.id === 'string' && typeof t.cron === 'string') : []
    } catch {
      this.tasks = []
    }
    return this.list()
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    await writeFile(this.file, `${JSON.stringify(this.tasks, null, 2)}\n`, 'utf8')
  }

  list(): ScheduledTask[] {
    return this.tasks.map((t) => ({ ...t }))
  }

  async add(input: {
    name: string
    cron: string
    prompt: string
    cwd: string
    mode?: ScheduledTaskMode
    group?: string
    model?: string
    providerId?: string
    expiresAt?: number
    enabled?: boolean
  }): Promise<ScheduledTask> {
    const fields = input.cron.trim().split(/\s+/)
    if (fields.length !== 5) throw new Error('Cron 表达式必须是标准 5 字段（分 时 日 月 周）')
    const mode: ScheduledTaskMode =
      input.mode === 'full' || input.mode === 'guarded' || input.mode === 'read-only' ? input.mode : 'read-only'
    const group = input.group?.trim() || undefined
    const model = input.model?.trim() || undefined
    const providerId = model ? input.providerId?.trim() || undefined : undefined
    const expiresAt = typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt) && input.expiresAt > 0
      ? Math.round(input.expiresAt)
      : undefined
    const task: ScheduledTask = {
      id: `sch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: input.name.trim() || '定时任务',
      cron: input.cron.trim(),
      prompt: input.prompt.trim(),
      cwd: input.cwd,
      mode,
      ...(group ? { group } : {}),
      ...(model ? { model } : {}),
      ...(providerId ? { providerId } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      enabled: input.enabled !== false,
      createdAt: Date.now(),
    }
    this.tasks.push(task)
    await this.save()
    return { ...task }
  }

  async update(
    id: string,
    patch: {
      name?: string
      cron?: string
      prompt?: string
      cwd?: string
      mode?: ScheduledTaskMode
      group?: string
      model?: string
      providerId?: string
      expiresAt?: number | null
      enabled?: boolean
    },
  ): Promise<ScheduledTask | null> {
    const task = this.tasks.find((t) => t.id === id)
    if (!task) return null
    if (typeof patch.cron === 'string') {
      const fields = patch.cron.trim().split(/\s+/)
      if (fields.length !== 5) throw new Error('Cron 表达式必须是标准 5 字段（分 时 日 月 周）')
      task.cron = patch.cron.trim()
    }
    if (typeof patch.name === 'string' && patch.name.trim()) task.name = patch.name.trim()
    if (typeof patch.prompt === 'string' && patch.prompt.trim()) task.prompt = patch.prompt.trim()
    if (typeof patch.cwd === 'string' && patch.cwd.trim()) task.cwd = patch.cwd.trim()
    if (patch.mode === 'full' || patch.mode === 'guarded' || patch.mode === 'read-only') task.mode = patch.mode
    if (patch.group !== undefined) {
      const g = patch.group.trim()
      if (g) task.group = g
      else delete task.group
    }
    if (patch.model !== undefined) {
      const m = patch.model.trim()
      if (m) task.model = m
      else {
        delete task.model
        delete task.providerId
      }
    }
    if (patch.providerId !== undefined) {
      const pid = patch.providerId.trim()
      if (pid && task.model) task.providerId = pid
      else delete task.providerId
    }
    if (patch.expiresAt !== undefined) {
      if (typeof patch.expiresAt === 'number' && Number.isFinite(patch.expiresAt) && patch.expiresAt > 0) {
        task.expiresAt = Math.round(patch.expiresAt)
      } else {
        delete task.expiresAt
      }
    }
    if (typeof patch.enabled === 'boolean') task.enabled = patch.enabled
    await this.save()
    return { ...task }
  }

  async setSessionId(id: string, sessionId: string | null): Promise<ScheduledTask | null> {
    const task = this.tasks.find((t) => t.id === id)
    if (!task) return null
    const clean = (sessionId ?? '').trim()
    if (clean) task.sessionId = clean
    else delete task.sessionId
    await this.save()
    return { ...task }
  }

  async runNow(id: string): Promise<ScheduledTask | null> {
    const task = this.tasks.find((t) => t.id === id)
    if (!task) return null
    task.lastRunAt = Date.now()
    await this.save().catch(() => undefined)
    await this.onTrigger?.({ ...task })
    return { ...task }
  }

  async toggle(id: string, enabled?: boolean): Promise<ScheduledTask | null> {
    const task = this.tasks.find((t) => t.id === id)
    if (!task) return null
    task.enabled = typeof enabled === 'boolean' ? enabled : !task.enabled
    await this.save()
    return { ...task }
  }

  async remove(id: string): Promise<boolean> {
    const before = this.tasks.length
    this.tasks = this.tasks.filter((t) => t.id !== id)
    if (this.tasks.length === before) return false
    await this.save()
    return true
  }

  /** 检查并触发当前分钟到期的任务（同一分钟内不会重复触发） */
  async tick(now: Date = new Date()): Promise<ScheduledTask[]> {
    const minuteBucket = Math.floor(now.getTime() / 60_000)
    const triggered: ScheduledTask[] = []
    let dirty = false
    for (const task of this.tasks) {
      if (!task.enabled) continue
      if (task.expiresAt && now.getTime() > task.expiresAt) continue
      const lastBucket = task.lastRunAt ? Math.floor(task.lastRunAt / 60_000) : -1
      if (lastBucket === minuteBucket) continue
      if (!matchesCron(task.cron, now)) continue
      task.lastRunAt = now.getTime()
      dirty = true
      triggered.push({ ...task })
      try {
        await this.onTrigger?.({ ...task })
      } catch {
        /* 单个定时任务执行异常不影响其他任务 */
      }
    }
    if (dirty) await this.save().catch(() => undefined)
    return triggered
  }

  start(intervalMs = 30_000): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick()
    }, intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }
}
