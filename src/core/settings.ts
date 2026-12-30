/**
 * 设置：模型端点 / API Key / 模型名。
 *
 * 落在 `<data>/config.json` —— 数据目录本来就是"这个人的 PackLeader 数据"的家，
 * 会话、审计、checkpoint 都在里面，配置没必要再找一个地方。
 *
 * 优先级（高 → 低）：命令行参数 > 环境变量 > 这个文件 > 内置默认值。
 * 见 cli.ts resolveConfig：这样 CI 里用 env 覆盖，桌面上用界面写入，两边不打架。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Mode } from './types.ts'
import { cleanSkills, mergeSkills, type SkillState } from './skills.ts'
import { cleanMcpServers, type McpServersMap } from './mcp.ts'
import { cleanPermissionRules, type PermissionRules } from './policy.ts'
import type { CustomModelPrice } from './usage.ts'
import { DEFAULT_UPDATE_FEED_URL, type UpdateMode } from './updater.ts'

export interface BudgetSettings {
  /** 单轮费用阈值（人民币元） */
  perTurnRmb?: number
  /** 单日费用阈值（人民币元） */
  dailyRmb?: number
  /** 超限动作：warn 仅提醒（默认）/ pause 弹窗确认是否继续 */
  action?: 'warn' | 'pause'
}

export interface ModelRoutesSettings {
  /** 轻量快模型（用于上下文压缩摘要、轻量辅助任务） */
  fastModel?: string
  /** 快模型所属供应商 id（留空沿用当前供应商） */
  fastProviderId?: string
  /** 主供应商连续故障（429/5xx/超时）时按顺序切换的备用供应商 id 列表 */
  fallbackProviderIds?: string[]
}

export interface WebSearchSettings {
  /** Tavily Search API Key */
  tavilyApiKey?: string
  /** Exa Search API Key */
  exaApiKey?: string
  /** 自定义搜索端点（如自建 SearXNG URL） */
  searchUrl?: string
  /** 自定义搜索端点可选 Bearer Key */
  searchApiKey?: string
}

export type TtsProtocol = 'deepseek' | 'doubao' | 'openai'

export interface TtsProviderConfig {
  /** 稳定标识（如 deepseek / doubao / custom-xxx） */
  id: string
  /** 显示名（如 DeepSeek / 豆包语音 / OpenAI） */
  name: string
  /** 协议类型：deepseek | doubao | openai */
  protocol?: TtsProtocol
  /** 服务商接口地址 */
  endpoint: string
  /** API Key */
  apiKey?: string
  /** 可选模型名（豆包默认 doubao-seed-tts-3.0；OpenAI 默认 tts-1；DeepSeek 留空） */
  model?: string
  /** 可选自定义音色列表（逗号分隔） */
  voices?: string
}

export interface TtsSettings {
  /** 当前生效的收费在线 TTS 服务商接口地址（同步自当前激活供应商，兼容旧配置与独立播放器） */
  endpoint?: string
  /** 当前生效的 TTS 服务商 API Key */
  apiKey?: string
  /** 当前生效的模型名 */
  model?: string
  /** 当前生效的自定义音色列表（逗号分隔） */
  voices?: string
  /** 当前生效的协议类型 */
  protocol?: TtsProtocol
  /** 多供应商配置列表 */
  providers?: TtsProviderConfig[]
  /** 当前激活的供应商 id */
  activeProvider?: string
}

export const UPDATE_MODES = ['auto', 'notify', 'manual'] as const
export interface UpdateSettings {
  /** 更新源清单地址（指向 latest.json） */
  feedUrl?: string
  /** auto=自动下载就绪 / notify=自动检查并提醒（默认）/ manual=仅手动检查 */
  mode?: UpdateMode
}

/** 四档权限；config.json 里写坏了就当没写 */
export const MODES = ['read-only', 'plan', 'guarded', 'full'] as const

/**
 * 推断不出来的模型按这个窗口算（200k）。兼容 API 的响应里没有窗口这一项，
 * 不填又不猜的话界面上只能显示「未设置」，百分比一片空白。
 * 用户在模型表里填的值、以及能按名字认出来的，都优先于这个默认。
 */
export const DEFAULT_CONTEXT_WINDOW = 200_000

/**
 * 性能日志三档：
 *   off   全关，一条不写（自己排查兼容性时用）
 *   basic 只记启动分段、卡顿、交互响应与轮次汇总（缺省，一天几 MB 以内）
 *   full  再加逐 tick 明细与每 5s 的资源采样（查内存泄漏/CPU 尖峰时开）
 */
export const PERF_MODES = ['off', 'basic', 'full'] as const
export type PerfMode = (typeof PERF_MODES)[number]

/**
 * 一个供应商（OpenAI 兼容的一家服务）：端点 + Key + 默认模型。
 *
 * 为什么要一份列表：同一个人手上常常有好几个端点（公司网关、本地 Ollama、
 * 官方 API），来回改一个 baseURL 就得重填 Key，还容易把上一个 Key 弄丢。
 * 列表里每项自带 Key，切换只是换「当前用哪个」，互不覆盖。
 * 名字是给人认的（界面上点它），只作标识不当主键——允许重名，靠 id 区分。
 */
export interface Provider {
  /** 稳定标识：界面选中项靠它，改名字也不会丢选中 */
  id: string
  /** 显示名（空＝用端点兜底显示） */
  name: string
  baseURL: string
  apiKey: string
  model: string
  /** 接口协议：留空 = 按 baseURL 自动识别（openai / openai-responses / anthropic / codex-cli / agy-cli） */
  api?: 'openai' | 'openai-responses' | 'anthropic' | 'codex-cli' | 'agy-cli'
  /** 这家默认的上下文窗口上限（token）；用户按模型规格填，兼容 API 的标准响应里没有这一项 */
  contextWindow?: number
  /**
   * 「模型名 → 上限」：一家挂多个模型时各自窗口不一样（128K 的便宜模型和 950K 的长上下文）。
   * 有这一项就按模型名取，取不到再退回 contextWindow。
   */
  modelContextWindows?: Record<string, number>
  /**
   * 这家能用的模型名。对话框底部的模型菜单按它分组列出来；没拉取过就是空，
   * 由 modelsOf 用当前 model 兜底（老 config.json 没有这个字段也能用）。
   */
  models?: string[]
}

export interface Settings {
  /** 供应商列表；旧版本只有一个 baseURL/apiKey，读到时会在 providersOf 里折成一项 */
  providers?: Provider[]
  /** 当前用哪个供应商（存 id）；找不到就回落到列表第一项 */
  activeProvider?: string
  /**
   * 以下三个是「当前生效值」的快照，保留是为了两件事：
   * 1) 兼容只认识 baseURL/apiKey/model 的旧版本与手写 config.json；
   * 2) 环境变量/命令行覆盖时，界面仍要知道原本存的是什么。
   * 由 saveSettings 在写入时同步成当前供应商的值，不要让它们跟列表不一致。
   */
  baseURL?: string
  apiKey?: string
  model?: string
  /**
   * 权限档：界面上切过一次就记下来，下次启动接着用。
   * 不记的话每次开程序都退回 guarded——用户以为「完全权限」已经给过了，
   * 实际每一步写/执行仍在弹审批。
   */
  mode?: Mode
  /** 验证命令：留空＝自动识别（npm test / cargo test / go test / pytest） */
  verify?: string
  /** 模型能不能看图；开了才把图片作为 image part 发过去。缺省＝开（见 DEFAULT_VISION） */
  vision?: boolean
  /** 性能日志：见 PERF_MODES；缺省＝basic */
  perf?: PerfMode
  /** 自动更新配置（更新源地址 + 更新方式） */
  update?: UpdateSettings
  /**
   * 日志目录：工具调用日志、性能日志、界面运行日志都往这一处落。
   * 留空＝默认 ~/.packleader/logs（环境变量 PL_LOGS 优先于这里的值）。
   */
  logsDir?: string
  /**
   * 首字节超时（秒）：请求发出去多久还没等到第一个字节就算失败。
   * 长上下文（几十次工具调用之后）服务端 prefill 很慢，30 秒那种默认值会把正常请求判死，
   * 所以缺省给到 120 秒；真遇到更慢的网关就在 config.json 里写大一点。
   */
  firstByteSecs?: number
  /** 流空闲超时（秒）：两个数据块之间最多等多久，缺省 180 */
  idleSecs?: number
  /** 单次请求整体上限（秒），缺省 900 */
  requestSecs?: number
  /**
   * 思考等级：auto（不传参，服务端默认）/ low / medium / high。
   * 靠 OpenAI 兼容的 `reasoning_effort` 字段透传，见 reasoningExtraBody()。
   */
  reasoningEffort?: ReasoningEffort
  /** 技能插件：{ <id>: { enabled, config } }；凭据只存这里（本机数据目录），不进日志明文 */
  skills?: Record<string, SkillState>
  /** 外部 MCP 服务配置（兼容标准 mcpServers JSON 结构） */
  mcpServers?: McpServersMap
  /** Antigravity CLI 可执行文件自定义路径（留空则自动探测 PATH / %LOCALAPPDATA%\agy\bin\agy.exe） */
  agyPath?: string
  /** Antigravity CLI 额外工作目录（每次对话自动作为 --add-dir 传入） */
  agyAddDirs?: string[]
  /** 持久化细粒度权限规则（allow / ask / deny） */
  permissionRules?: PermissionRules
  /** 费用预算提醒与熔断护栏 */
  budget?: BudgetSettings
  /** 自定义模型单价表（人民币 / 1M tokens，覆盖内置单价） */
  customPrices?: CustomModelPrice[]
  /** 模型分级路由与备用供应商自动 Fallback */
  routes?: ModelRoutesSettings
  /** 联网搜索（web_search）API Key 与自定义端点配置（优先级低于同名环境变量） */
  webSearch?: WebSearchSettings
  /** 收费在线语音朗读（TTS）服务商配置（地址、Key、可选模型与音色） */
  tts?: TtsSettings
}

/** 超时类字段的取值范围（秒）：手改坏了也不会把客户端设成 0 秒或者 100 小时 */
export const TIMEOUT_RANGES = {
  firstByteSecs: [5, 3600],
  idleSecs: [5, 3600],
  requestSecs: [30, 7200],
} as const

/**
 * 看图默认开。
 *
 * 理由：现在在用的模型基本都支持视觉，而默认关掉的话，用户拖一张截图进来，
 * 模型只看到"文件名 + 大小"，答非所问还看不出为什么——这个坑比多传几 KB 图片贵得多。
 * 真遇到不支持视觉的模型（或想省 token），在设置里取消勾选即可，那个 false 会存进 config.json。
 */
export const DEFAULT_VISION = true

/** 读设置里的视觉开关：没写过这个字段就按默认算，别把 undefined 传下去 */
export const visionFrom = (s: Settings): boolean => (typeof s.vision === 'boolean' ? s.vision : DEFAULT_VISION)

/**
 * 思考等级（reasoning effort）。
 *
 * `auto` = 不发这个字段，让服务端按自己的默认走。这一点很关键：OpenAI 兼容端点里
 * 有一部分（vLLM / 自建网关 / 老版本代理）遇到不认识的字段会直接 400，
 * 所以只有用户明确选了档位才把它塞进请求体。
 */
export const REASONING_LEVELS = ['auto', 'low', 'medium', 'high'] as const
export type ReasoningEffort = (typeof REASONING_LEVELS)[number]

export const DEFAULT_REASONING: ReasoningEffort = 'auto'

/** 读设置里的思考等级；没写过 / 写坏了都按 auto（不传参）算 */
export const reasoningFrom = (s: Settings): ReasoningEffort =>
  typeof s.reasoningEffort === 'string' && (REASONING_LEVELS as readonly string[]).includes(s.reasoningEffort)
    ? (s.reasoningEffort as ReasoningEffort)
    : DEFAULT_REASONING

/**
 * 折成请求体的额外字段。
 * auto 返回 undefined —— 客户端据此决定「不加这个 key」，而不是塞一个空值进去。
 */
export function reasoningExtraBody(level: ReasoningEffort): Record<string, unknown> | undefined {
  if (level === 'auto') return undefined
  return { reasoning_effort: level }
}

export const settingsPath = (dataDir: string): string => join(dataDir, 'config.json')

/** 把设置里的秒折算成客户端的毫秒超时；没配的字段不出现，交给客户端自己的默认值 */
export function llmTimeoutsOf(s: Settings): { firstByteMs?: number; idleMs?: number; timeoutMs?: number } {
  const out: { firstByteMs?: number; idleMs?: number; timeoutMs?: number } = {}
  if (typeof s.firstByteSecs === 'number') out.firstByteMs = s.firstByteSecs * 1000
  if (typeof s.idleSecs === 'number') out.idleMs = s.idleSecs * 1000
  if (typeof s.requestSecs === 'number') out.timeoutMs = s.requestSecs * 1000
  return out
}

function coerce(raw: unknown): Settings {
  const out: Settings = {}
  if (!raw || typeof raw !== 'object') return out
  const obj = raw as Record<string, unknown>
  for (const k of ['baseURL', 'apiKey', 'model', 'verify'] as const) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) out[k] = v.trim()
  }
  if (Array.isArray(obj.providers)) {
    const list: Provider[] = []
    for (const raw of obj.providers) {
      const p = coerceProvider(raw)
      // 同 id 重复（手改出来的）只留第一个，否则界面上点哪一行都不确定
      if (p && !list.some((x) => x.id === p.id)) list.push(p)
    }
    if (list.length) out.providers = list
  }
  if (typeof obj.activeProvider === 'string' && obj.activeProvider.trim()) out.activeProvider = obj.activeProvider.trim()
  if (typeof obj.vision === 'boolean') out.vision = obj.vision
  if (typeof obj.reasoningEffort === 'string' && (REASONING_LEVELS as readonly string[]).includes(obj.reasoningEffort)) {
    out.reasoningEffort = obj.reasoningEffort as ReasoningEffort
  }
  if (typeof obj.perf === 'string' && (PERF_MODES as readonly string[]).includes(obj.perf)) {
    out.perf = obj.perf as PerfMode
  }
  if (typeof obj.mode === 'string' && (MODES as readonly string[]).includes(obj.mode)) {
    out.mode = obj.mode as Mode
  }
  for (const k of ['firstByteSecs', 'idleSecs', 'requestSecs'] as const) {
    const v = obj[k]
    if (typeof v !== 'number' || !Number.isFinite(v)) continue
    const [lo, hi] = TIMEOUT_RANGES[k]
    out[k] = Math.min(hi, Math.max(lo, Math.round(v)))
  }
  const skills = cleanSkills(obj.skills)
  if (skills) out.skills = skills
  const mcpServers = cleanMcpServers(obj.mcpServers)
  if (mcpServers) out.mcpServers = mcpServers
  if (typeof obj.agyPath === 'string' && obj.agyPath.trim()) {
    out.agyPath = obj.agyPath.trim()
  }
  if (Array.isArray(obj.agyAddDirs)) {
    const dirs = obj.agyAddDirs
      .map((d) => (typeof d === 'string' ? d.trim() : ''))
      .filter(Boolean)
      .slice(0, 12)
    if (dirs.length) out.agyAddDirs = dirs
  }
  const permRules = cleanPermissionRules(obj.permissionRules)
  if (permRules) out.permissionRules = permRules
  if (obj.budget && typeof obj.budget === 'object' && !Array.isArray(obj.budget)) {
    const b = obj.budget as Record<string, unknown>
    const bud: BudgetSettings = {}
    const pt = Number(b.perTurnRmb)
    if (Number.isFinite(pt) && pt > 0) bud.perTurnRmb = pt
    const dr = Number(b.dailyRmb)
    if (Number.isFinite(dr) && dr > 0) bud.dailyRmb = dr
    if (b.action === 'warn' || b.action === 'pause') bud.action = b.action
    if (Object.keys(bud).length) out.budget = bud
  }
  if (Array.isArray(obj.customPrices)) {
    const prices: CustomModelPrice[] = []
    for (const item of obj.customPrices) {
      if (!item || typeof item !== 'object') continue
      const p = item as Record<string, unknown>
      const pattern = typeof p.pattern === 'string' ? p.pattern.trim() : ''
      const input = Number(p.input)
      const output = Number(p.output)
      if (!pattern || !Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) continue
      const rec: CustomModelPrice = { pattern, input, output }
      const cr = Number(p.cacheRead)
      if (Number.isFinite(cr) && cr >= 0) rec.cacheRead = cr
      const cw = Number(p.cacheWrite)
      if (Number.isFinite(cw) && cw >= 0) rec.cacheWrite = cw
      prices.push(rec)
    }
    if (prices.length) out.customPrices = prices.slice(0, 50)
  }
  if (obj.routes && typeof obj.routes === 'object' && !Array.isArray(obj.routes)) {
    const r = obj.routes as Record<string, unknown>
    const routes: ModelRoutesSettings = {}
    if (typeof r.fastModel === 'string' && r.fastModel.trim()) routes.fastModel = r.fastModel.trim()
    if (typeof r.fastProviderId === 'string' && r.fastProviderId.trim()) routes.fastProviderId = r.fastProviderId.trim()
    if (Array.isArray(r.fallbackProviderIds)) {
      const ids = (r.fallbackProviderIds as unknown[])
        .map((x) => (typeof x === 'string' ? x.trim() : ''))
        .filter(Boolean)
        .slice(0, 8)
      if (ids.length) routes.fallbackProviderIds = ids
    }
    if (Object.keys(routes).length) out.routes = routes
  }
  if (obj.update && typeof obj.update === 'object' && !Array.isArray(obj.update)) {
    const u = obj.update as Record<string, unknown>
    const upd: UpdateSettings = {}
    if (typeof u.feedUrl === 'string' && u.feedUrl.trim()) upd.feedUrl = u.feedUrl.trim()
    if (typeof u.mode === 'string' && (UPDATE_MODES as readonly string[]).includes(u.mode)) {
      upd.mode = u.mode as UpdateMode
    }
    if (upd.feedUrl || upd.mode) out.update = upd
  }
  if (obj.webSearch && typeof obj.webSearch === 'object' && !Array.isArray(obj.webSearch)) {
    const w = obj.webSearch as Record<string, unknown>
    const ws: WebSearchSettings = {}
    if (typeof w.tavilyApiKey === 'string' && w.tavilyApiKey.trim()) ws.tavilyApiKey = w.tavilyApiKey.trim()
    if (typeof w.exaApiKey === 'string' && w.exaApiKey.trim()) ws.exaApiKey = w.exaApiKey.trim()
    if (typeof w.searchUrl === 'string' && w.searchUrl.trim()) ws.searchUrl = w.searchUrl.trim()
    if (typeof w.searchApiKey === 'string' && w.searchApiKey.trim()) ws.searchApiKey = w.searchApiKey.trim()
    if (Object.keys(ws).length) out.webSearch = ws
  }
  if (obj.tts && typeof obj.tts === 'object' && !Array.isArray(obj.tts)) {
    const t = obj.tts as Record<string, unknown>
    const tts: TtsSettings = {}
    if (typeof t.endpoint === 'string' && t.endpoint.trim()) tts.endpoint = t.endpoint.trim()
    if (typeof t.apiKey === 'string' && t.apiKey.trim()) tts.apiKey = t.apiKey.trim()
    if (typeof t.model === 'string' && t.model.trim()) tts.model = t.model.trim()
    if (typeof t.voices === 'string' && t.voices.trim()) tts.voices = t.voices.trim()
    if (t.protocol === 'deepseek' || t.protocol === 'doubao' || t.protocol === 'openai') tts.protocol = t.protocol
    if (typeof t.activeProvider === 'string' && t.activeProvider.trim()) tts.activeProvider = t.activeProvider.trim()
    if (Array.isArray(t.providers)) {
      const list: TtsProviderConfig[] = []
      const seen = new Set<string>()
      for (const raw of t.providers) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        const p = raw as Record<string, unknown>
        const id = typeof p.id === 'string' ? p.id.trim() : ''
        const endpoint = typeof p.endpoint === 'string' ? p.endpoint.trim() : ''
        if (!id || !endpoint || seen.has(id)) continue
        seen.add(id)
        const item: TtsProviderConfig = {
          id,
          name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : id,
          endpoint,
        }
        if (p.protocol === 'deepseek' || p.protocol === 'doubao' || p.protocol === 'openai') item.protocol = p.protocol
        if (typeof p.apiKey === 'string' && p.apiKey.trim()) item.apiKey = p.apiKey.trim()
        if (typeof p.model === 'string' && p.model.trim()) item.model = p.model.trim()
        if (typeof p.voices === 'string' && p.voices.trim()) item.voices = p.voices.trim()
        list.push(item)
      }
      if (list.length) tts.providers = list
    }
    if (Object.keys(tts).length) out.tts = tts
  }
  return out
}

/** 手改过的 JSON 常常带 BOM，剥掉再解析 */
const stripBom = (s: string): string => s.replace(/^\uFEFF/, '')

/** 单条供应商的净化：缺端点的直接丢掉（用不了还不如没有） */
function coerceProvider(raw: unknown): Provider | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const str = (k: string): string => (typeof obj[k] === 'string' ? (obj[k] as string).trim() : '')
  const baseURL = str('baseURL')
  if (!baseURL) return undefined
  const id = str('id') || `p-${Math.random().toString(36).slice(2, 10)}`
  const p: Provider = { id, name: str('name'), baseURL, apiKey: str('apiKey'), model: str('model') }
  const api = str('api')
  if (api === 'openai' || api === 'openai-responses' || api === 'anthropic' || api === 'codex-cli' || api === 'agy-cli') p.api = api
  // 上下文窗口上限：只有正整数才算数，写坏了当没写（算不出百分比也比算错好）
  if (typeof obj.contextWindow === 'number' && Number.isSafeInteger(obj.contextWindow) && obj.contextWindow > 0) {
    p.contextWindow = obj.contextWindow
  }
  const overrides = cleanContextOverrides(obj.modelContextWindows)
  if (overrides) p.modelContextWindows = overrides
  const models = cleanModels(obj.models)
  if (models) {
    // 当前 model 必须在这家的列表里：菜单上要靠它打勾
    if (p.model && !models.includes(p.model)) models.unshift(p.model)
    p.models = models
  }
  return p
}

/**
 * 把设置折成「一份供应商列表 + 当前选中项」。
 *
 * 旧版 config.json 只有顶层 baseURL/apiKey/model，这里就把它当成唯一的一家供应商：
 * 用户不需要为了升级重填一遍 Key，切到列表形态也不会丢配置。
 * 顶层那三个字段是「当前生效值」的快照，读的时候反过来补进当前这家供应商——
 * 手改成 `{providers:[{...}], baseURL:"..."}` 这种混搭也能自洽。
 */
export function providersOf(s: Settings): { list: Provider[]; active: string } {
  const list: Provider[] = (s.providers ?? []).map((p) => ({ ...p }))
  if (!list.length) {
    if (!s.baseURL) return { list: [], active: '' }
    list.push({ id: 'p-default', name: '', baseURL: s.baseURL, apiKey: s.apiKey ?? '', model: s.model ?? '' })
    return { list, active: list[0]!.id }
  }
  const active = list.some((p) => p.id === s.activeProvider) ? s.activeProvider! : list[0]!.id
  // 顶层快照（baseURL/apiKey/model）只回填给「端点对得上的那一家」：
  // 单独的 /model、改 Key 这类只写顶层字段的调用，据此落到它该落的那家身上。
  // 反过来，切 activeProvider 时顶层快照属于旧的那家，绝不能拿去覆盖新选中的这家。
  const snap = s.baseURL ? list.find((p) => p.baseURL === s.baseURL) : undefined
  if (snap) {
    if (s.apiKey) snap.apiKey = s.apiKey
    if (s.model) snap.model = s.model
  }
  return { list, active }
}

/** 当前生效的供应商；一个都没配时返回 undefined（调用方自己兜默认端点） */
export function activeProviderOf(s: Settings): Provider | undefined {
  const { list, active } = providersOf(s)
  return list.find((p) => p.id === active) ?? list[0]
}

/** 模型名清洗：去空、去重（保序）、上限 200 条；一条都没有就当没写 */
function cleanModels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const x of raw) {
    if (typeof x !== 'string') continue
    const m = x.trim()
    if (!m || out.includes(m)) continue
    out.push(m)
    if (out.length >= 200) break
  }
  return out.length ? out : undefined
}

/**
 * 「模型名 → 上下文上限」清洗：丢掉非名字、非正整数的项；一条都不剩就当没写。
 * 手写 config.json 里塞了字符串 "128000" 这种也顺手接受。
 */
export function cleanContextOverrides(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const name = String(k ?? '').trim()
    if (!name) continue
    const n = Number(v)
    if (!Number.isSafeInteger(n) || n <= 0) continue
    out[name] = n
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * 按模型名猜上下文窗口（token）：不少端点把窗口写进模型名里，例如
 * `qwen2.5-128k`、`glm-4-1m`、`gemini-1.5-pro-2m`、`deepseek-v3-64K`。
 * 认不出就返回 undefined，由 contextWindowOf 回落到全局默认。猜错的代价只是
 * 百分比不准；用户填过值的那一侧永远优先，所以这里可以放心猜。
 */
export function inferContextWindow(model: string): number | undefined {
  const name = (model ?? '').trim().toLowerCase()
  if (!name) return undefined
  // 带单位的写法（128k / 1m / 2M），取最靠后的那个：名字前面常带版本号（v3-0324-128k）
  const unit = /(\d+(?:\.\d+)?)\s*([km])(?![a-z0-9])/g
  let hit: number | undefined
  for (let m = unit.exec(name); m; m = unit.exec(name)) {
    const n = Number(m[1])
    if (!Number.isFinite(n) || n <= 0) continue
    const tokens = Math.round(n * (m[2] === 'm' ? 1_000_000 : 1_000))
    // 4k 以下的多半是别的东西（量化位宽、张量并行数），不当窗口
    if (tokens >= 4000 && tokens <= 100_000_000) hit = tokens
  }
  if (hit) return hit
  // 主流模型家族默认窗口推断（用户显式配置 modelContextWindows / contextWindow 始终优先）
  if (/(?:^|[-_/:])gemini\b/.test(name)) return 1_000_000
  if (/gpt-4\.1\b/.test(name)) return 1_000_000
  if (/(?:gpt-5|codex)\b/.test(name)) return 400_000
  if (/\bclaude\b/.test(name)) return 200_000
  if (/\b(?:deepseek|qwen)\b/.test(name)) return 128_000
  return undefined
}

/**
 * 某个模型在这家供应商下的上下文上限。取值顺序：
 *   1) 用户在模型表里给这个模型填的（modelContextWindows）
 *   2) 这家老的「一家一个上限」（contextWindow，老 config.json 里可能还有）
 *   3) 留空则统一默认 200k（DEFAULT_CONTEXT_WINDOW），与设置面板「留空 = 默认 200」保持一致
 */
export function contextWindowOf(p: Provider | undefined, model: string): number | undefined {
  if (!p) return undefined
  const hit = model ? p.modelContextWindows?.[model] : undefined
  if (typeof hit === 'number' && hit > 0) return hit
  if (typeof p.contextWindow === 'number' && p.contextWindow > 0) return p.contextWindow
  return DEFAULT_CONTEXT_WINDOW
}

/**
 * 一家供应商可供选择的模型：缓存过的列表优先，没缓存就用当前 model 兜底。
 *
 * 界面底部的模型菜单按这个分组画；返回的列表里一定包含当前正在用的那个模型，
 * 否则菜单上「打勾的那一项」会找不到自己在哪一行。
 */
export function modelsOf(p: Provider): string[] {
  const list = cleanModels(p.models) ?? []
  const cur = p.model?.trim() ?? ''
  if (cur && !list.includes(cur)) list.unshift(cur)
  return list
}

/** 界面上的显示名：没起名字就用端点 */
export function providerLabel(p: Provider): string {
  return p.name || p.baseURL
}

/**
 * 保存前的清洗：去空白、丢掉没端点的项、补 id、去重。
 * 放在这里而不是界面里，是因为手写 config.json 也有可能踩到这些，读取路径要同样干净。
 */
export function normalizeProviders(list: Provider[]): Provider[] {
  const out: Provider[] = []
  for (const raw of list) {
    const baseURL = raw.baseURL?.trim() ?? ''
    if (!baseURL) continue
    const id = raw.id?.trim() || `p-${Math.random().toString(36).slice(2, 10)}`
    if (out.some((p) => p.id === id)) continue
    const p: Provider = {
      id,
      name: raw.name?.trim() ?? '',
      baseURL,
      apiKey: raw.apiKey?.trim() ?? '',
      model: raw.model?.trim() ?? '',
    }
    if (raw.api === 'openai' || raw.api === 'openai-responses' || raw.api === 'anthropic' || raw.api === 'codex-cli' || raw.api === 'agy-cli') {
      p.api = raw.api
    }
    if (typeof raw.contextWindow === 'number' && Number.isSafeInteger(raw.contextWindow) && raw.contextWindow > 0) {
      p.contextWindow = raw.contextWindow
    }
    const overrides = cleanContextOverrides(raw.modelContextWindows)
    if (overrides) p.modelContextWindows = overrides
    const models = cleanModels(raw.models)
    if (models) {
      if (p.model && !models.includes(p.model)) models.unshift(p.model)
      p.models = models
    }
    out.push(p)
  }
  return out
}

export async function loadSettings(dataDir: string): Promise<Settings> {
  try {
    return coerce(JSON.parse(stripBom(await readFile(settingsPath(dataDir), 'utf8'))))
  } catch {
    return {}
  }
}

/** 同步版：resolveConfig 在 CLI 启动路径上是同步的，不想为了读一个小 JSON 引入 async */
export function loadSettingsSync(dataDir: string): Settings {
  try {
    return coerce(JSON.parse(stripBom(readFileSync(settingsPath(dataDir), 'utf8'))))
  } catch {
    return {}
  }
}

/** 合并写入：只覆盖传进来的字段，空字符串视为"不动那个字段"（界面上留空＝保持原值） */
export async function saveSettings(
  dataDir: string,
  patch: Omit<Settings, 'skills'> & { skills?: Record<string, { enabled?: boolean; config?: Record<string, unknown> }> },
): Promise<Settings> {
  const merged: Settings = { ...(await loadSettings(dataDir)) }
  // 供应商列表是"整份替换"的语义：界面里删掉一家就得真删掉，
  // 逐项合并做不到「删除」，也会让 id 复用时的覆盖关系变得说不清。
  if (patch.providers !== undefined) {
    merged.providers = normalizeProviders(patch.providers)
    // 整份替换供应商时，顶层快照属于「旧的那家」：先清掉，
    // 否则 providersOf 会把旧 Key 回填到新的当前家（免鉴权端点会被塞上别家的 Key）
    delete merged.baseURL
    delete merged.apiKey
    delete merged.model
  } else {
    if (patch.baseURL?.trim()) merged.baseURL = patch.baseURL.trim()
    if (patch.apiKey?.trim()) merged.apiKey = patch.apiKey.trim()
    if (patch.model?.trim()) merged.model = patch.model.trim()
  }
  // 权限档：只接三档合法值，手改坏了不能把策略带进一个没有分支的状态
  if (patch.mode !== undefined && (MODES as readonly string[]).includes(patch.mode)) merged.mode = patch.mode
  // verify 是唯一「空串也有意义」的字段：空串＝回到自动识别，所以得真删掉
  if (patch.vision !== undefined) {
    // 默认值是 true，所以 false 必须明确写进文件——删掉字段会被当成"没设置过"，
    // 下次启动又按默认开回来，用户就永远关不掉了
    merged.vision = patch.vision
  }
  if (patch.verify !== undefined) {
    if (patch.verify.trim()) merged.verify = patch.verify.trim()
    else delete merged.verify
  }
  // 思考等级：三档 + auto。写坏了就当没写——不能因为一个手改错的字段
  // 往请求体里塞一个厂商不认的 reasoning_effort（那会直接 400）
  if (patch.reasoningEffort !== undefined && (REASONING_LEVELS as readonly string[]).includes(patch.reasoningEffort)) {
    merged.reasoningEffort = patch.reasoningEffort
  }
  // 性能日志开关：三档，写坏了就当没写（不能因为一个手改错的字段把采集带进未知状态）
  if (patch.perf !== undefined && (PERF_MODES as readonly string[]).includes(patch.perf)) merged.perf = patch.perf
  // 日志目录：空串＝回到默认，所以空的时候把字段删掉（跟 verify 一个语义）
  if (patch.logsDir !== undefined) {
    if (patch.logsDir.trim()) merged.logsDir = patch.logsDir.trim()
    else delete merged.logsDir
  }
  // 超时是纯数字配置：界面上暂不暴露，但手写 config.json / 以后加输入框都能走这条路
  for (const k of ['firstByteSecs', 'idleSecs', 'requestSecs'] as const) {
    const v = patch[k]
    if (typeof v === 'number' && Number.isFinite(v)) merged[k] = v
  }
  // 技能插件：整份替换（界面每次发全量）；secret 字段留空＝保持原值，在 mergeSkills 里处理
  if (patch.skills !== undefined) {
    merged.skills = mergeSkills(merged.skills, patch.skills)
  }
  // 外部 MCP 服务：整份替换（支持清空全部 MCP 服务）
  if (patch.mcpServers !== undefined) {
    const cleaned = cleanMcpServers(patch.mcpServers)
    if (cleaned) merged.mcpServers = cleaned
    else delete merged.mcpServers
  }
  // Antigravity CLI 自定义可执行文件路径（空串＝恢复自动探测）
  if (patch.agyPath !== undefined) {
    const p = patch.agyPath.trim()
    if (p) merged.agyPath = p
    else delete merged.agyPath
  }
  // Antigravity CLI 额外工作目录（空数组＝清空）
  if (patch.agyAddDirs !== undefined) {
    const dirs = patch.agyAddDirs.map((d) => d.trim()).filter(Boolean).slice(0, 12)
    if (dirs.length) merged.agyAddDirs = dirs
    else delete merged.agyAddDirs
  }
  if (patch.permissionRules !== undefined) {
    const cleaned = cleanPermissionRules(patch.permissionRules)
    if (cleaned) merged.permissionRules = cleaned
    else delete merged.permissionRules
  }
  if (patch.budget !== undefined) {
    const nextBud: BudgetSettings = {}
    if (typeof patch.budget.perTurnRmb === 'number' && Number.isFinite(patch.budget.perTurnRmb) && patch.budget.perTurnRmb > 0) {
      nextBud.perTurnRmb = patch.budget.perTurnRmb
    }
    if (typeof patch.budget.dailyRmb === 'number' && Number.isFinite(patch.budget.dailyRmb) && patch.budget.dailyRmb > 0) {
      nextBud.dailyRmb = patch.budget.dailyRmb
    }
    if (patch.budget.action === 'warn' || patch.budget.action === 'pause') nextBud.action = patch.budget.action
    if (Object.keys(nextBud).length) merged.budget = nextBud
    else delete merged.budget
  }
  if (patch.customPrices !== undefined) {
    const list = patch.customPrices
      .filter((p) => p && typeof p.pattern === 'string' && p.pattern.trim() && Number.isFinite(p.input) && Number.isFinite(p.output))
      .slice(0, 50)
    if (list.length) merged.customPrices = list
    else delete merged.customPrices
  }
  if (patch.routes !== undefined) {
    const nextRoutes: ModelRoutesSettings = {}
    if (typeof patch.routes.fastModel === 'string' && patch.routes.fastModel.trim()) {
      nextRoutes.fastModel = patch.routes.fastModel.trim()
    }
    if (typeof patch.routes.fastProviderId === 'string' && patch.routes.fastProviderId.trim()) {
      nextRoutes.fastProviderId = patch.routes.fastProviderId.trim()
    }
    if (Array.isArray(patch.routes.fallbackProviderIds)) {
      const ids = patch.routes.fallbackProviderIds.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 8)
      if (ids.length) nextRoutes.fallbackProviderIds = ids
    }
    if (Object.keys(nextRoutes).length) merged.routes = nextRoutes
    else delete merged.routes
  }
  // 自动更新配置：增量合并 feedUrl / mode
  if (patch.update !== undefined) {
    const nextUpdate: UpdateSettings = { ...(merged.update ?? {}) }
    if (patch.update.feedUrl !== undefined) {
      const u = patch.update.feedUrl.trim()
      if (u) nextUpdate.feedUrl = u
      else delete nextUpdate.feedUrl
    }
    if (patch.update.mode !== undefined && (UPDATE_MODES as readonly string[]).includes(patch.update.mode)) {
      nextUpdate.mode = patch.update.mode
    }
    if (nextUpdate.feedUrl || nextUpdate.mode) merged.update = nextUpdate
    else delete merged.update
  }
  // 联网搜索配置：undefined 保持原值，空串清除，非空串覆盖
  if (patch.webSearch !== undefined) {
    const nextWs: WebSearchSettings = { ...(merged.webSearch ?? {}) }
    for (const k of ['tavilyApiKey', 'exaApiKey', 'searchUrl', 'searchApiKey'] as const) {
      const v = patch.webSearch[k]
      if (v === undefined) continue
      const trimmed = v.trim()
      if (trimmed) nextWs[k] = trimmed
      else delete nextWs[k]
    }
    if (Object.keys(nextWs).length) merged.webSearch = nextWs
    else delete merged.webSearch
  }
  // 收费在线 TTS 语音服务配置（支持多供应商列表 + 兼容旧扁平字段同步）
  if (patch.tts !== undefined) {
    const nextTts: TtsSettings = { ...(merged.tts ?? {}) }
    if (Array.isArray(patch.tts.providers)) {
      const prevMap = new Map((merged.tts?.providers ?? []).map((p) => [p.id, p]))
      const cleaned: TtsProviderConfig[] = []
      const seen = new Set<string>()
      for (const raw of patch.tts.providers) {
        const id = (raw.id || '').trim()
        const endpoint = (raw.endpoint || '').trim()
        if (!id || !endpoint || seen.has(id)) continue
        seen.add(id)
        const prev = prevMap.get(id)
        const item: TtsProviderConfig = {
          id,
          name: (raw.name || '').trim() || id,
          endpoint,
        }
        if (raw.protocol === 'deepseek' || raw.protocol === 'doubao' || raw.protocol === 'openai') {
          item.protocol = raw.protocol
        }
        // apiKey: undefined 沿用已保存值；空串清除；非空串覆盖
        if (raw.apiKey === undefined) {
          if (prev?.apiKey) item.apiKey = prev.apiKey
        } else if (raw.apiKey.trim()) {
          item.apiKey = raw.apiKey.trim()
        }
        if (raw.model?.trim()) item.model = raw.model.trim()
        if (raw.voices?.trim()) item.voices = raw.voices.trim()
        cleaned.push(item)
      }
      if (cleaned.length) {
        nextTts.providers = cleaned
        const wantActive = (patch.tts.activeProvider ?? nextTts.activeProvider ?? '').trim()
        const active = cleaned.find((p) => p.id === wantActive) ?? cleaned[0]!
        nextTts.activeProvider = active.id
        // 同步激活供应商到顶层字段，确保旧逻辑与独立播放器 PackLeaderPlayer.exe 直接生效
        nextTts.endpoint = active.endpoint
        if (active.apiKey) nextTts.apiKey = active.apiKey
        else delete nextTts.apiKey
        if (active.model) nextTts.model = active.model
        else delete nextTts.model
        if (active.voices) nextTts.voices = active.voices
        else delete nextTts.voices
        if (active.protocol) nextTts.protocol = active.protocol
        else delete nextTts.protocol
      } else {
        delete nextTts.providers
        delete nextTts.activeProvider
      }
    } else {
      for (const k of ['endpoint', 'apiKey', 'model', 'voices'] as const) {
        const v = patch.tts[k]
        if (v === undefined) continue
        const trimmed = v.trim()
        if (trimmed) nextTts[k] = trimmed
        else delete nextTts[k]
      }
      if (patch.tts.protocol !== undefined) {
        if (patch.tts.protocol) nextTts.protocol = patch.tts.protocol
        else delete nextTts.protocol
      }
      if (patch.tts.activeProvider !== undefined) {
        const ap = patch.tts.activeProvider.trim()
        if (ap) nextTts.activeProvider = ap
        else delete nextTts.activeProvider
      }
    }
    if (Object.keys(nextTts).length) merged.tts = nextTts
    else delete merged.tts
  }
  // 当前供应商：只接列表里存在的 id（界面传错了不至于让下次启动没供应商可用）
  if (patch.activeProvider !== undefined) {
    const { list } = providersOf(merged)
    const want = patch.activeProvider.trim()
    if (want && list.some((p) => p.id === want)) merged.activeProvider = want
    else if (!want) delete merged.activeProvider
  }
  // 收口：顶层快照（baseURL/apiKey/model）与当前供应商必须一致。
  // 旧版本、手写 config.json 和 CLI 只认这三个字段，列表改了却不更新它们，
  // 就会出现「界面显示 A、实际请求打 B」的鬼故事；反过来 /model 这种单字段
  // 改动也会经 providersOf 落回当前供应商身上。
  {
    const { list, active } = providersOf(merged)
    if (list.length) {
      const cur = list.find((p) => p.id === active) ?? list[0]!
      merged.providers = list
      merged.activeProvider = cur.id
      merged.baseURL = cur.baseURL
      if (cur.apiKey) merged.apiKey = cur.apiKey
      else delete merged.apiKey
      if (cur.model) merged.model = cur.model
      else delete merged.model
    }
  }
  await mkdir(dataDir, { recursive: true })
  await writeFile(settingsPath(dataDir), `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
  return merged
}

/** 给界面看的"已设置过"提示：只露头尾，不要把 key 整个吐到屏幕上 */
export function maskKey(key: string): string {
  if (!key) return ''
  if (key.length <= 8) return '****'
  return `${key.slice(0, 4)}…${key.slice(-4)}`
}

/** 读取生效的自动更新配置（未配置时回落到默认更新源与 notify 模式） */
export function updateSettingsOf(s: Settings | undefined): { feedUrl: string; mode: UpdateMode } {
  const feedUrl = s?.update?.feedUrl?.trim() || DEFAULT_UPDATE_FEED_URL
  const rawMode = s?.update?.mode
  const mode: UpdateMode = rawMode && (UPDATE_MODES as readonly string[]).includes(rawMode) ? rawMode : 'notify'
  return { feedUrl, mode }
}
