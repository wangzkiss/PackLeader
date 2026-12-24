// 轻量零依赖 Cron 定时任务调度器（Schedule）：
//   - 标准 5 字段 Cron 解析器（分 时 日 月 周），支持 `*`、`*/n`、`a-b`、`a,b,c`；
//   - 任务清单持久化在 `<dataDir>/schedules.json`，配合桌面托盘常驻进程实现定期巡检/日报/监控。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface ScheduledTask {
  id: string
  name: string
  // 标准 5 字段 Cron 表达式，如 "0 9 * * 1-5" 或 "*/30 * * * *"
  cron: string
  prompt: string
  cwd: string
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

/** 判断指定时间是否命中 5 字段 Cron 表达式（按本地时间：分 时 日 月 周） */
export function matchesCron(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return false
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string]
  const minute = date.getMinutes()
  const hour = date.getHours()
  const dom = date.getDate()
  const month = date.getMonth() + 1
  const dow = date.getDay() // 0=周日 .. 6=周六
  return (
    matchCronField(minF, minute, 0, 59) &&
    matchCronField(hourF, hour, 0, 23) &&
    matchCronField(domF, dom, 1, 31) &&
    matchCronField(monF, month, 1, 12) &&
    (matchCronField(dowF, dow, 0, 6) || (dow === 0 && matchCronField(dowF, 7, 0, 7)))
  )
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

  async add(input: { name: string; cron: string; prompt: string; cwd: string; enabled?: boolean }): Promise<ScheduledTask> {
    const fields = input.cron.trim().split(/\s+/)
    if (fields.length !== 5) throw new Error('Cron 表达式必须是标准 5 字段（分 时 日 月 周）')
    const task: ScheduledTask = {
      id: `sch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: input.name.trim() || '定时任务',
      cron: input.cron.trim(),
      prompt: input.prompt.trim(),
      cwd: input.cwd,
      enabled: input.enabled !== false,
      createdAt: Date.now(),
    }
    this.tasks.push(task)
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
