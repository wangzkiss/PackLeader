/**
 * 用量记录查询看板：按时间区间、自然月、时段、模型聚合 `llm_calls`，
 * 并按主流模型公开单价估算人民币花费（仅作对账参考，未命中单价表记 0）。
 */

export type UsageRange = 'today' | '24h' | '7d' | '30d' | 'month' | 'all'

export interface RawLlmCallRecord {
  id: number
  sessionId: string
  sessionTitle: string
  model: string
  prompt: number
  completion: number
  cacheRead: number
  cacheWrite: number
  ms: number
  finish: string | null
  error: string | null
  at: number
}

export interface UsageMonthOption {
  month: string
  totalTokens: number
  costRmb: number
  requests: number
}

export interface UsageBucket {
  key: string
  label: string
  tokens: number
  inputUncached: number
  cacheRead: number
  cacheWrite: number
  completion: number
  requests: number
  costRmb: number
}

export interface UsageModelRow {
  model: string
  requests: number
  inputUncached: number
  cacheRead: number
  cacheWrite: number
  completion: number
  totalTokens: number
  costRmb: number
  sharePct: number
  avgMs: number
  priced: boolean
}

export interface UsageRecentRow {
  id: number
  at: number
  sessionId: string
  sessionTitle: string
  model: string
  finish: string
  error: string | null
  inputUncached: number
  cacheRead: number
  cacheWrite: number
  completion: number
  totalTokens: number
  costRmb: number
  ms: number
}

export interface UsageSummary {
  totalTokens: number
  inputUncached: number
  cacheRead: number
  cacheWrite: number
  completion: number
  costRmb: number
  pricedRequests: number
  requests: number
  unreportedUsage: number
  avgTokensPerRequest: number
  avgMs: number
}

export interface UsageReport {
  range: UsageRange
  month: string
  rangeLabel: string
  bucketKind: 'hour' | 'day' | 'month'
  bucketRangeLabel: string
  months: UsageMonthOption[]
  summary: UsageSummary
  buckets: UsageBucket[]
  byModel: UsageModelRow[]
  recent: UsageRecentRow[]
  generatedAt: number
}

/** 单价单位：人民币元 / 1M tokens */
interface ModelPrice {
  pattern: RegExp
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
}

/** 用户自定义模型单价配置（存 config.json，优先于内置 MODEL_PRICES 匹配） */
export interface CustomModelPrice {
  /** 模型名子串或正则（不区分大小写） */
  pattern: string
  input: number
  cacheRead?: number
  cacheWrite?: number
  output: number
}

let customCompiledPrices: ModelPrice[] = []

/** 更新运行时自定义模型单价表（非法正则自动降级为字面子串匹配） */
export function setCustomModelPrices(list: CustomModelPrice[] | undefined): void {
  if (!Array.isArray(list) || !list.length) {
    customCompiledPrices = []
    return
  }
  const out: ModelPrice[] = []
  for (const item of list) {
    if (!item || typeof item.pattern !== 'string' || !item.pattern.trim()) continue
    const input = Number(item.input)
    const output = Number(item.output)
    if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) continue
    let re: RegExp
    try {
      re = new RegExp(item.pattern.trim(), 'i')
    } catch {
      const escaped = item.pattern.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      re = new RegExp(escaped, 'i')
    }
    const cacheRead = Number.isFinite(Number(item.cacheRead)) && Number(item.cacheRead) >= 0 ? Number(item.cacheRead) : input * 0.1
    const cacheWrite = Number.isFinite(Number(item.cacheWrite)) && Number(item.cacheWrite) >= 0 ? Number(item.cacheWrite) : input
    out.push({ pattern: re, input, cacheRead, cacheWrite, output })
  }
  customCompiledPrices = out
}

/**
 * 统一拆分输入 token 口径：
 *   - OpenAI / Anthropic 标准口径：`prompt` 为总输入（已包含 cacheRead + cacheWrite），未缓存输入 = prompt - cacheRead - cacheWrite；
 *   - Antigravity ACP 等部分上游：`prompt` 仅上报未缓存新输入（此时 prompt > 0 且 prompt < cacheRead + cacheWrite），
 *     若直接相减会把未缓存输入误算为 0。此处自动识别并还原真实未缓存输入与总输入。
 */
export function splitPromptUsage(
  rawPrompt: number,
  rawCacheRead: number,
  rawCacheWrite = 0,
): { prompt: number; inputUncached: number; cacheRead: number; cacheWrite: number } {
  const prompt = Math.max(0, Number(rawPrompt) || 0)
  const cacheRead = Math.max(0, Number(rawCacheRead) || 0)
  const cacheWrite = Math.max(0, Number(rawCacheWrite) || 0)
  const cachedTotal = cacheRead + cacheWrite
  if (prompt > 0 && cachedTotal > 0 && prompt < cachedTotal) {
    return { prompt: prompt + cachedTotal, inputUncached: prompt, cacheRead, cacheWrite }
  }
  return { prompt, inputUncached: Math.max(0, prompt - cachedTotal), cacheRead, cacheWrite }
}

/** 估算单次模型调用的人民币费用（优先自定义单价表，其次内置单价表） */
export function estimateCallCostRmb(
  model: string,
  usage: { prompt: number; completion: number; cacheRead: number; cacheWrite?: number },
): number {
  const m = (model ?? '').trim()
  const hit =
    customCompiledPrices.find((p) => p.pattern.test(m)) ??
    MODEL_PRICES.find((p) => p.pattern.test(m))
  if (!hit) return 0
  const { inputUncached, cacheRead, cacheWrite } = splitPromptUsage(usage.prompt, usage.cacheRead, usage.cacheWrite ?? 0)
  return (
    (inputUncached * hit.input +
      cacheRead * hit.cacheRead +
      cacheWrite * hit.cacheWrite +
      usage.completion * hit.output) /
    1_000_000
  )
}

const MODEL_PRICES: ModelPrice[] = [
  // DeepSeek
  { pattern: /deepseek.*(reasoner|r1)/i, input: 4, cacheRead: 1, cacheWrite: 4, output: 16 },
  { pattern: /deepseek.*flash/i, input: 0.5, cacheRead: 0.05, cacheWrite: 0.5, output: 2 },
  { pattern: /deepseek/i, input: 2, cacheRead: 0.2, cacheWrite: 2, output: 8 },
  // Qwen / 通义千问
  { pattern: /qwen.*turbo/i, input: 0.3, cacheRead: 0.06, cacheWrite: 0.3, output: 0.6 },
  { pattern: /qwen.*(max)/i, input: 2.4, cacheRead: 0.48, cacheWrite: 2.4, output: 9.6 },
  { pattern: /qwen|qwq/i, input: 0.8, cacheRead: 0.16, cacheWrite: 0.8, output: 2 },
  // Anthropic Claude (按 7.2 汇率折算 RMB)
  { pattern: /claude.*opus/i, input: 108, cacheRead: 10.8, cacheWrite: 135, output: 540 },
  { pattern: /claude.*haiku/i, input: 5.76, cacheRead: 0.58, cacheWrite: 7.2, output: 28.8 },
  { pattern: /claude/i, input: 21.6, cacheRead: 2.16, cacheWrite: 27, output: 108 },
  // OpenAI (按 7.2 汇率折算 RMB)
  { pattern: /gpt-4o-mini|gpt-4\.1-mini|gpt-5-mini|o4-mini|o3-mini/i, input: 1.08, cacheRead: 0.54, cacheWrite: 1.08, output: 4.32 },
  { pattern: /gpt-4\.1-nano|gpt-5-nano/i, input: 0.72, cacheRead: 0.18, cacheWrite: 0.72, output: 2.88 },
  { pattern: /gpt-4o|gpt-4\.1|gpt-5|o1|o3/i, input: 14.4, cacheRead: 3.6, cacheWrite: 14.4, output: 57.6 },
  // Google Gemini (按 7.2 汇率折算 RMB)
  { pattern: /gemini.*flash/i, input: 1.08, cacheRead: 0.27, cacheWrite: 1.08, output: 4.32 },
  { pattern: /gemini/i, input: 9, cacheRead: 2.25, cacheWrite: 9, output: 72 },
  // GLM / Kimi / MiniMax / Doubao
  { pattern: /glm-4-flash/i, input: 0.1, cacheRead: 0.02, cacheWrite: 0.1, output: 0.1 },
  { pattern: /glm/i, input: 1, cacheRead: 0.2, cacheWrite: 1, output: 4 },
  { pattern: /kimi|moonshot/i, input: 2, cacheRead: 0.5, cacheWrite: 2, output: 8 },
  { pattern: /minimax/i, input: 1, cacheRead: 0.2, cacheWrite: 1, output: 4 },
  { pattern: /doubao/i, input: 0.8, cacheRead: 0.16, cacheWrite: 0.8, output: 2 },
]

export function estimateLlmCostRmb(
  model: string,
  inputUncached: number,
  cacheRead: number,
  cacheWrite: number,
  completion: number,
): { costRmb: number; priced: boolean } {
  const m = model.trim()
  if (!m) return { costRmb: 0, priced: false }
  const rule =
    customCompiledPrices.find((p) => p.pattern.test(m)) ??
    MODEL_PRICES.find((p) => p.pattern.test(m))
  if (!rule) return { costRmb: 0, priced: false }
  const cost =
    (inputUncached * rule.input +
      cacheRead * rule.cacheRead +
      cacheWrite * rule.cacheWrite +
      completion * rule.output) /
    1_000_000
  return { costRmb: cost, priced: true }
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

export function formatLocalMonth(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`
}

function formatLocalDay(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function formatLocalHourKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:00`
}

function formatLocalDateTime(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

function parseMonth(month: string | undefined, fallbackMs: number): { year: number; monthIdx: number; key: string } {
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    const year = Number(month.slice(0, 4))
    const monthIdx = Number(month.slice(5, 7)) - 1
    if (monthIdx >= 0 && monthIdx <= 11) {
      return { year, monthIdx, key: `${year}-${pad2(monthIdx + 1)}` }
    }
  }
  const d = new Date(fallbackMs)
  return { year: d.getFullYear(), monthIdx: d.getMonth(), key: formatLocalMonth(fallbackMs) }
}

export interface ResolvedRange {
  range: UsageRange
  month: string
  fromMs: number | null
  toMs: number | null
  bucketKind: 'hour' | 'day' | 'month'
  rangeLabel: string
}

export function resolveUsageRange(range: UsageRange, month?: string, nowMs = Date.now()): ResolvedRange {
  const parsedMonth = parseMonth(month, nowMs)
  const todayStart = startOfLocalDay(nowMs)
  const tomorrowStart = new Date(new Date(todayStart).getFullYear(), new Date(todayStart).getMonth(), new Date(todayStart).getDate() + 1).getTime()

  if (range === 'today') {
    return {
      range,
      month: parsedMonth.key,
      fromMs: todayStart,
      toMs: tomorrowStart,
      bucketKind: 'hour',
      rangeLabel: `统计区间 ${formatLocalDateTime(todayStart)} ~ ${formatLocalDateTime(tomorrowStart)}（今天，本地时区）`,
    }
  }
  if (range === '24h') {
    const fromMs = nowMs - 24 * 3600 * 1000
    return {
      range,
      month: parsedMonth.key,
      fromMs,
      toMs: nowMs,
      bucketKind: 'hour',
      rangeLabel: `统计区间 ${formatLocalDateTime(fromMs)} ~ ${formatLocalDateTime(nowMs)}（近 24 小时，本地时区）`,
    }
  }
  if (range === '7d') {
    const d = new Date(todayStart)
    const fromMs = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 6).getTime()
    return {
      range,
      month: parsedMonth.key,
      fromMs,
      toMs: tomorrowStart,
      bucketKind: 'day',
      rangeLabel: `统计区间 ${formatLocalDateTime(fromMs)} ~ ${formatLocalDateTime(tomorrowStart)}（近 7 天，本地时区）`,
    }
  }
  if (range === '30d') {
    const d = new Date(todayStart)
    const fromMs = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 29).getTime()
    return {
      range,
      month: parsedMonth.key,
      fromMs,
      toMs: tomorrowStart,
      bucketKind: 'day',
      rangeLabel: `统计区间 ${formatLocalDateTime(fromMs)} ~ ${formatLocalDateTime(tomorrowStart)}（近 30 天，本地时区）`,
    }
  }
  if (range === 'all') {
    return {
      range,
      month: parsedMonth.key,
      fromMs: null,
      toMs: null,
      bucketKind: 'day',
      rangeLabel: '统计区间 全部历史记录（本地时区）',
    }
  }
  // 默认：自然月
  const fromMs = new Date(parsedMonth.year, parsedMonth.monthIdx, 1).getTime()
  const toMs = new Date(parsedMonth.year, parsedMonth.monthIdx + 1, 1).getTime()
  return {
    range: 'month',
    month: parsedMonth.key,
    fromMs,
    toMs,
    bucketKind: 'day',
    rangeLabel: `统计区间 ${formatLocalDateTime(fromMs)} ~ ${formatLocalDateTime(toMs)}（按自然月，本地时区）`,
  }
}

function normalizeRow(r: RawLlmCallRecord) {
  const completion = Math.max(0, Number(r.completion) || 0)
  const { prompt, inputUncached, cacheRead, cacheWrite } = splitPromptUsage(r.prompt, r.cacheRead, r.cacheWrite)
  const totalTokens = inputUncached + cacheRead + cacheWrite + completion
  const { costRmb, priced } = estimateLlmCostRmb(r.model, inputUncached, cacheRead, cacheWrite, completion)
  return {
    ...r,
    prompt,
    completion,
    cacheRead,
    cacheWrite,
    inputUncached,
    totalTokens,
    costRmb,
    priced,
    ms: Math.max(0, Number(r.ms) || 0),
  }
}

export function buildUsageReport(
  allRows: RawLlmCallRecord[],
  opts: { range?: UsageRange; month?: string; recentLimit?: number; nowMs?: number } = {},
): UsageReport {
  const nowMs = opts.nowMs ?? Date.now()
  const range: UsageRange = opts.range ?? 'today'
  const recentLimit = Math.max(1, Math.min(200, opts.recentLimit ?? 80))
  const resolved = resolveUsageRange(range, opts.month, nowMs)

  // 1. 统计所有自然月选项（始终包含当前月和选中月）
  const monthMap = new Map<string, UsageMonthOption>()
  const ensureMonth = (m: string) => {
    let entry = monthMap.get(m)
    if (!entry) {
      entry = { month: m, totalTokens: 0, costRmb: 0, requests: 0 }
      monthMap.set(m, entry)
    }
    return entry
  }
  ensureMonth(formatLocalMonth(nowMs))
  ensureMonth(resolved.month)

  const normalized = allRows.map(normalizeRow)
  for (const r of normalized) {
    const m = ensureMonth(formatLocalMonth(r.at))
    m.totalTokens += r.totalTokens
    m.costRmb += r.costRmb
    m.requests += 1
  }
  const months = [...monthMap.values()].sort((a, b) => b.month.localeCompare(a.month))

  // 2. 过滤当前区间
  const filtered = normalized.filter((r) => {
    if (resolved.fromMs !== null && r.at < resolved.fromMs) return false
    if (resolved.toMs !== null && r.at >= resolved.toMs) return false
    return true
  })

  // 3. 汇总 KPI & 按模型聚合
  let totalTokens = 0
  let inputUncached = 0
  let cacheRead = 0
  let cacheWrite = 0
  let completion = 0
  let costRmb = 0
  let pricedRequests = 0
  let unreportedUsage = 0
  let totalMs = 0

  const modelMap = new Map<
    string,
    {
      model: string
      requests: number
      inputUncached: number
      cacheRead: number
      cacheWrite: number
      completion: number
      totalTokens: number
      costRmb: number
      totalMs: number
      priced: boolean
    }
  >()

  for (const r of filtered) {
    totalTokens += r.totalTokens
    inputUncached += r.inputUncached
    cacheRead += r.cacheRead
    cacheWrite += r.cacheWrite
    completion += r.completion
    costRmb += r.costRmb
    if (r.priced) pricedRequests += 1
    if (r.totalTokens === 0) unreportedUsage += 1
    totalMs += r.ms

    const key = r.model || '(unknown)'
    let m = modelMap.get(key)
    if (!m) {
      m = {
        model: key,
        requests: 0,
        inputUncached: 0,
        cacheRead: 0,
        cacheWrite: 0,
        completion: 0,
        totalTokens: 0,
        costRmb: 0,
        totalMs: 0,
        priced: r.priced,
      }
      modelMap.set(key, m)
    }
    m.requests += 1
    m.inputUncached += r.inputUncached
    m.cacheRead += r.cacheRead
    m.cacheWrite += r.cacheWrite
    m.completion += r.completion
    m.totalTokens += r.totalTokens
    m.costRmb += r.costRmb
    m.totalMs += r.ms
    m.priced = m.priced || r.priced
  }

  const requests = filtered.length
  const summary: UsageSummary = {
    totalTokens,
    inputUncached,
    cacheRead,
    cacheWrite,
    completion,
    costRmb,
    pricedRequests,
    requests,
    unreportedUsage,
    avgTokensPerRequest: requests > 0 ? Math.round(totalTokens / requests) : 0,
    avgMs: requests > 0 ? Math.round(totalMs / requests) : 0,
  }

  const byModel: UsageModelRow[] = [...modelMap.values()]
    .map((m) => ({
      model: m.model,
      requests: m.requests,
      inputUncached: m.inputUncached,
      cacheRead: m.cacheRead,
      cacheWrite: m.cacheWrite,
      completion: m.completion,
      totalTokens: m.totalTokens,
      costRmb: m.costRmb,
      sharePct: totalTokens > 0 ? (m.totalTokens / totalTokens) * 100 : requests > 0 ? (m.requests / requests) * 100 : 0,
      avgMs: m.requests > 0 ? Math.round(m.totalMs / m.requests) : 0,
      priced: m.priced,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests)

  // 4. 生成时间序列柱状图桶
  let bucketKind: 'hour' | 'day' | 'month' = resolved.bucketKind
  const buckets: UsageBucket[] = []
  const bucketMap = new Map<string, UsageBucket>()

  const addEmptyBucket = (key: string, label: string) => {
    const b: UsageBucket = {
      key,
      label,
      tokens: 0,
      inputUncached: 0,
      cacheRead: 0,
      cacheWrite: 0,
      completion: 0,
      requests: 0,
      costRmb: 0,
    }
    buckets.push(b)
    bucketMap.set(key, b)
  }

  if (resolved.range === 'today') {
    const base = new Date(resolved.fromMs!)
    for (let h = 0; h < 24; h++) {
      const t = new Date(base.getFullYear(), base.getMonth(), base.getDate(), h).getTime()
      addEmptyBucket(formatLocalHourKey(t), `${pad2(h)}:00`)
    }
  } else if (resolved.range === '24h') {
    const endHour = new Date(nowMs)
    const startHour = new Date(endHour.getFullYear(), endHour.getMonth(), endHour.getDate(), endHour.getHours() - 23)
    for (let i = 0; i < 24; i++) {
      const t = new Date(
        startHour.getFullYear(),
        startHour.getMonth(),
        startHour.getDate(),
        startHour.getHours() + i,
      ).getTime()
      const d = new Date(t)
      addEmptyBucket(formatLocalHourKey(t), `${pad2(d.getHours())}:00`)
    }
  } else if (resolved.range === '7d' || resolved.range === '30d' || resolved.range === 'month') {
    const startMs = resolved.fromMs!
    // 本月时只展示到今天（避免右侧一大片未来空白天），历史月展示整月
    const todayEnd = new Date(
      new Date(nowMs).getFullYear(),
      new Date(nowMs).getMonth(),
      new Date(nowMs).getDate() + 1,
    ).getTime()
    const effectiveEndMs =
      resolved.range === 'month' && resolved.month === formatLocalMonth(nowMs)
        ? Math.min(resolved.toMs!, todayEnd)
        : resolved.toMs!
    const cur = new Date(startMs)
    while (cur.getTime() < effectiveEndMs) {
      const key = formatLocalDay(cur.getTime())
      addEmptyBucket(key, `${pad2(cur.getMonth() + 1)}-${pad2(cur.getDate())}`)
      cur.setDate(cur.getDate() + 1)
    }
  } else {
    // all：跨度 <= 60 天按天，否则按月
    if (filtered.length > 0) {
      let minAt = filtered[0]!.at
      let maxAt = filtered[0]!.at
      for (const r of filtered) {
        if (r.at < minAt) minAt = r.at
        if (r.at > maxAt) maxAt = r.at
      }
      const spanDays = (maxAt - minAt) / (24 * 3600 * 1000)
      if (spanDays <= 60) {
        bucketKind = 'day'
        const cur = new Date(startOfLocalDay(minAt))
        const end = startOfLocalDay(maxAt)
        while (cur.getTime() <= end) {
          const key = formatLocalDay(cur.getTime())
          addEmptyBucket(key, `${pad2(cur.getMonth() + 1)}-${pad2(cur.getDate())}`)
          cur.setDate(cur.getDate() + 1)
        }
      } else {
        bucketKind = 'month'
        const s = new Date(minAt)
        const e = new Date(maxAt)
        const cur = new Date(s.getFullYear(), s.getMonth(), 1)
        const end = new Date(e.getFullYear(), e.getMonth(), 1)
        while (cur.getTime() <= end.getTime()) {
          const key = formatLocalMonth(cur.getTime())
          addEmptyBucket(key, key)
          cur.setMonth(cur.getMonth() + 1)
        }
      }
    }
  }

  for (const r of filtered) {
    const key =
      bucketKind === 'hour'
        ? formatLocalHourKey(r.at)
        : bucketKind === 'month'
          ? formatLocalMonth(r.at)
          : formatLocalDay(r.at)
    let b = bucketMap.get(key)
    if (!b) {
      const label = bucketKind === 'hour' ? key.slice(11) : bucketKind === 'month' ? key : key.slice(5)
      b = {
        key,
        label,
        tokens: 0,
        inputUncached: 0,
        cacheRead: 0,
        cacheWrite: 0,
        completion: 0,
        requests: 0,
        costRmb: 0,
      }
      buckets.push(b)
      bucketMap.set(key, b)
    }
    b.tokens += r.totalTokens
    b.inputUncached += r.inputUncached
    b.cacheRead += r.cacheRead
    b.cacheWrite += r.cacheWrite
    b.completion += r.completion
    b.requests += 1
    b.costRmb += r.costRmb
  }

  const bucketRangeLabel =
    buckets.length > 0
      ? `${buckets[0]!.key} ~ ${buckets[buckets.length - 1]!.key}（纵轴 = token，悬停看具体数值）`
      : '当前区间暂无请求记录'

  // 5. 最近请求（按时间倒序）
  const recent: UsageRecentRow[] = [...filtered]
    .sort((a, b) => b.at - a.at || b.id - a.id)
    .slice(0, recentLimit)
    .map((r) => ({
      id: r.id,
      at: r.at,
      sessionId: r.sessionId,
      sessionTitle: r.sessionTitle || r.sessionId.slice(0, 12),
      model: r.model || '(unknown)',
      finish: r.error ? 'error' : r.finish || 'stop',
      error: r.error,
      inputUncached: r.inputUncached,
      cacheRead: r.cacheRead,
      cacheWrite: r.cacheWrite,
      completion: r.completion,
      totalTokens: r.totalTokens,
      costRmb: r.costRmb,
      ms: r.ms,
    }))

  return {
    range: resolved.range,
    month: resolved.month,
    rangeLabel: resolved.rangeLabel,
    bucketKind,
    bucketRangeLabel,
    months,
    summary,
    buckets,
    byModel,
    recent,
    generatedAt: nowMs,
  }
}
