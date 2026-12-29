/**
 * 每日工作日报引擎：
 *   - 扫描指定本地日期（YYYY-MM-DD）所有发生过对话的历史会话，提取当天提问、助手结论与变更文件摘要
 *   - 结合当前对话模型生成符合固定列表格式的日报：
 *       12-29
 *       1、【项目名】工作内容描述；
 *       2、【项目名】工作内容描述
 *   - 持久化归档到 <dataDir>/daily-reports/YYYY-MM-DD.md，支持随时回看、编辑与一键复制
 */

import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { OpenAiClient } from '../llm/openai.ts'
import type { LlmMessage } from './types.ts'
import { Session } from './session.ts'

export interface DailyReportConfig {
  /** 当无法识别项目名时的默认标签，如「日常工作」或「数智能效」 */
  defaultTag?: string
  /** 目录/关键词到项目标签的映射规则，如 "datawarehouse=数智能效,shuguang=曙光医院" */
  tagRules?: string
  /** 额外提示词约束（如字数、风格等） */
  extraPrompt?: string
}

export interface DailyTurnExcerpt {
  at: number
  userText: string
  assistantSummary: string
  touchedFiles: string[]
}

export interface DailySessionDigest {
  sessionId: string
  title: string
  cwd: string
  projectTag: string
  turnCount: number
  lastAt: number
  excerpts: DailyTurnExcerpt[]
}

export interface DailyReportArchiveItem {
  date: string
  updatedAt: number
  preview: string
  lineCount: number
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function formatLocalDate(d: Date = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function normalizeReportDate(raw?: string): string {
  const t = String(raw ?? '').trim()
  if (DATE_RE.test(t)) return t
  return formatLocalDate()
}

export function shortDateLabel(dateStr: string): string {
  const m = /^\d{4}-(\d{2}-\d{2})$/.exec(dateStr.trim())
  return m ? m[1]! : dateStr
}

function dayRangeMs(dateStr: string): { start: number; end: number } {
  const [y, m, d] = dateStr.split('-').map((n) => Number(n))
  const start = new Date(y!, (m || 1) - 1, d || 1, 0, 0, 0, 0).getTime()
  const end = new Date(y!, (m || 1) - 1, d || 1, 23, 59, 59, 999).getTime()
  return { start, end }
}

function parseTagRules(raw?: string): Array<{ key: string; tag: string }> {
  if (!raw) return []
  const out: Array<{ key: string; tag: string }> = []
  for (const part of raw.split(/[\r\n,，;；]+/)) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim().toLowerCase()
    const tag = part.slice(idx + 1).trim()
    if (key && tag) out.push({ key, tag })
  }
  return out
}

function inferProjectTag(cwd: string, title: string, sampleText: string, cfg?: DailyReportConfig): string {
  const rules = parseTagRules(cfg?.tagRules)
  const hay = `${cwd}\n${title}\n${sampleText}`.toLowerCase()
  for (const r of rules) {
    if (hay.includes(r.key)) return r.tag
  }
  const cleanCwd = cwd.replace(/[\\/]+$/, '')
  const base = cleanCwd ? basename(cleanCwd) : ''
  if (base && !/^[a-z]:$/i.test(base)) return base
  return cfg?.defaultTag?.trim() || '日常工作'
}

function compactText(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' [代码块] ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars)}…`
}

/** 采集指定本地日期当天所有有互动的历史会话摘要 */
export async function collectDailySessions(
  dataDir: string,
  dateStr?: string,
  opts?: { config?: DailyReportConfig; excludeSessionIds?: string[] },
): Promise<{ date: string; sessions: DailySessionDigest[] }> {
  const date = normalizeReportDate(dateStr)
  const { start, end } = dayRangeMs(date)
  const exclude = new Set((opts?.excludeSessionIds ?? []).map((x) => x.trim()).filter(Boolean))

  const all = await Session.list(dataDir)
  // 粗筛：只打开 updatedAt >= start 的会话（避免扫描几百个很早的历史会话）
  const candidates = all.filter((s) => s.updatedAt >= start && !exclude.has(s.id))
  const digests: DailySessionDigest[] = []

  for (const item of candidates) {
    let sess: Session
    try {
      sess = await Session.open(dataDir, item.id)
    } catch {
      continue
    }

    const excerpts: DailyTurnExcerpt[] = []
    let curUser = ''
    let curAt = 0
    let curAssistant = ''
    const curFiles = new Set<string>()
    let inDay = false

    const flushTurn = () => {
      if (!inDay || !curUser) return
      excerpts.push({
        at: curAt,
        userText: compactText(curUser, 260),
        assistantSummary: compactText(curAssistant, 320),
        touchedFiles: [...curFiles].slice(0, 6),
      })
      curUser = ''
      curAssistant = ''
      curFiles.clear()
      inDay = false
    }

    for (const ev of sess.events) {
      if (ev.kind === 'turn/start') {
        flushTurn()
        continue
      }
      if (ev.kind === 'user/message') {
        if (ev.at >= start && ev.at <= end) {
          if (curUser) {
            curUser = `${curUser} / ${ev.text}`
          } else {
            curUser = ev.text
            curAt = ev.at
            inDay = true
          }
        }
        continue
      }
      if (!inDay) continue
      if (ev.kind === 'assistant/message' && ev.text?.trim()) {
        curAssistant = ev.text
        continue
      }
      if (ev.kind === 'tool/call') {
        const args = (ev.call.args && typeof ev.call.args === 'object' ? ev.call.args : {}) as Record<string, unknown>
        const p = typeof args.path === 'string' ? args.path : typeof args.file === 'string' ? args.file : ''
        if (p) curFiles.add(basename(p))
      }
    }
    flushTurn()

    if (excerpts.length === 0) continue

    const cwd = sess.meta.cwd || item.cwd || ''
    const title = sess.meta.title || item.title || excerpts[0]!.userText.slice(0, 30)
    const sampleText = excerpts.map((e) => `${e.userText} ${e.assistantSummary}`).join(' ')
    const projectTag = inferProjectTag(cwd, title, sampleText, opts?.config)

    digests.push({
      sessionId: item.id,
      title,
      cwd,
      projectTag,
      turnCount: excerpts.length,
      lastAt: excerpts[excerpts.length - 1]!.at,
      excerpts,
    })
  }

  digests.sort((a, b) => a.lastAt - b.lastAt)
  return { date, sessions: digests }
}

/** 将采集的会话整理为给大模型的紧凑上下文 */
export function formatDigestForPrompt(dateStr: string, sessions: DailySessionDigest[], maxTotalChars = 16_000): string {
  const lines: string[] = [`日期：${dateStr}（共 ${sessions.length} 个活跃对话）`]
  let used = lines[0]!.length

  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i]!
    const head = `\n### 对话 ${i + 1}：${s.title}（目录：${s.cwd || '未知'}，推荐标签：${s.projectTag}，当天 ${s.turnCount} 轮）`
    if (used + head.length > maxTotalChars) break
    lines.push(head)
    used += head.length
    for (const ex of s.excerpts) {
      const filesPart = ex.touchedFiles.length ? ` [涉及文件: ${ex.touchedFiles.join(', ')}]` : ''
      const row = `- 问：${ex.userText}${filesPart}${ex.assistantSummary ? `\n  结：${ex.assistantSummary}` : ''}`
      if (used + row.length > maxTotalChars) break
      lines.push(row)
      used += row.length
    }
  }
  return lines.join('\n')
}

/** 构造生成日报的 System + User Prompt，严格对齐截图列表格式 */
export function buildDailyReportMessages(
  dateStr: string,
  sessions: DailySessionDigest[],
  cfg?: DailyReportConfig,
): LlmMessage[] {
  const mmdd = shortDateLabel(dateStr)
  const extra = cfg?.extraPrompt?.trim()
  const defaultTag = cfg?.defaultTag?.trim()

  const systemPrompt = [
    '你是专业的工作日报助手。请根据用户今天的历史对话记录，提炼并汇总成简洁、可直接发送的工作日报。',
    '',
    '【输出格式要求（必须严格遵守）】：',
    `1. 第一行只输出日期：${mmdd}`,
    '2. 从第二行开始，按中文顿号序号列表输出：1、 2、 3、 ...',
    '3. 每条必须以【项目或系统名】开头，紧跟具体完成的工作内容，例如：',
    `${mmdd}`,
    '1、【曙光医院】修复2026年基准值和节能量接口问题；',
    '2、【数智能效】处理数仓楚江租户设备点位整点丢失，数仓兼容问题',
    '3、【数智能效】清理开发环境和测试环境airflow历史数据和mysql的binlog日志，设置三天以前删除',
    '',
    '【内容归纳规则】：',
    '- 将同一项目/同一任务的多次追问与调试合并为 1 条精炼的工作成果，不要逐轮流水账。',
    '- 自动过滤与工作无关的闲聊、简单测试或“提交推送”等纯指令。',
    '- 项目名优先依据对话中提到的真实项目/客户/系统名称（如曙光医院、数智能效等），其次参考工作目录或推荐标签' +
      (defaultTag ? `，实在无法判断时使用【${defaultTag}】` : '') +
      '。',
    '- 语言简洁干练，突出“修复/实现/优化/排查/清理了什么”，每条控制在 15~55 字左右。',
    '- 只输出日报正文，不要输出任何开场白、结束语，也不要用 ``` 代码块包裹。',
    ...(extra ? ['', `【用户补充要求】：\n${extra}`] : []),
  ].join('\n')

  const userContent = formatDigestForPrompt(dateStr, sessions)
  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: `请根据以下 ${dateStr} 的对话记录总结今天的工作日报：\n\n${userContent}` },
  ]
}

/** 无可用大模型或调用失败时的本地兜底格式化 */
export function fallbackBuildDailyReport(dateStr: string, sessions: DailySessionDigest[]): string {
  const mmdd = shortDateLabel(dateStr)
  if (!sessions.length) return `${mmdd}\n1、【日常工作】今日暂无可汇总的对话记录`
  const lines = [mmdd]
  sessions.forEach((s, idx) => {
    const summary = s.title.replace(/\s+/g, ' ').trim() || s.excerpts[0]?.userText.slice(0, 48) || '完成相关开发与排查'
    const sep = idx < sessions.length - 1 ? '；' : ''
    lines.push(`${idx + 1}、【${s.projectTag}】${summary}${sep}`)
  })
  return lines.join('\n')
}

function cleanReportOutput(raw: string, dateStr: string): string {
  let text = raw.trim()
  // 去掉首尾 markdown 代码块围栏
  const fence = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/.exec(text)
  if (fence) text = fence[1]!.trim()
  const mmdd = shortDateLabel(dateStr)
  if (text && !text.startsWith(mmdd) && !text.startsWith(dateStr)) {
    text = `${mmdd}\n${text}`
  }
  return text
}

/** 调用 LLM 生成结构化日报正文 */
export async function generateDailyReportWithLlm(
  llm: OpenAiClient,
  dateStr: string,
  sessions: DailySessionDigest[],
  cfg?: DailyReportConfig,
): Promise<string> {
  if (!sessions.length) {
    return `${shortDateLabel(dateStr)}\n（当日暂无历史对话记录）`
  }
  const messages = buildDailyReportMessages(dateStr, sessions, cfg)
  const res = await llm.chat({ messages, tools: [] })
  const cleaned = cleanReportOutput(res.text || '', dateStr)
  return cleaned || fallbackBuildDailyReport(dateStr, sessions)
}

// ---------------- 本地归档存储：<dataDir>/daily-reports/YYYY-MM-DD.md ----------------

export const dailyReportsDir = (dataDir: string): string => join(dataDir, 'daily-reports')

export async function saveDailyReport(dataDir: string, dateStr: string, content: string): Promise<string> {
  const date = normalizeReportDate(dateStr)
  const dir = dailyReportsDir(dataDir)
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${date}.md`)
  await writeFile(file, `${content.trimEnd()}\n`, 'utf8')
  return file
}

export async function loadDailyReport(dataDir: string, dateStr: string): Promise<{ date: string; content: string; exists: boolean; updatedAt?: number }> {
  const date = normalizeReportDate(dateStr)
  const file = join(dailyReportsDir(dataDir), `${date}.md`)
  if (!existsSync(file)) return { date, content: '', exists: false }
  const [content, st] = await Promise.all([readFile(file, 'utf8'), stat(file)])
  return { date, content: content.trimEnd(), exists: true, updatedAt: Math.round(st.mtimeMs) }
}

export async function listDailyReports(dataDir: string): Promise<DailyReportArchiveItem[]> {
  const dir = dailyReportsDir(dataDir)
  if (!existsSync(dir)) return []
  const names = await readdir(dir)
  const items: DailyReportArchiveItem[] = []
  for (const name of names) {
    const m = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(name)
    if (!m) continue
    try {
      const p = join(dir, name)
      const [content, st] = await Promise.all([readFile(p, 'utf8'), stat(p)])
      const lines = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      const firstBody = lines.find((l) => /^\d+[、.]/.test(l)) ?? lines[1] ?? lines[0] ?? ''
      items.push({
        date: m[1]!,
        updatedAt: Math.round(st.mtimeMs),
        preview: firstBody.slice(0, 60),
        lineCount: lines.filter((l) => /^\d+[、.]/.test(l)).length,
      })
    } catch {
      /* ignore */
    }
  }
  items.sort((a, b) => b.date.localeCompare(a.date))
  return items
}
