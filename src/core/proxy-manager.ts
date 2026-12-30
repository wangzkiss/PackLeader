/**
 * PackLeader 内置网络代理管理器（Clash / Mihomo 兼容内核）：
 *   - 支持双运行模式：
 *       1) managed（默认）：按需从更新服务器下载 mihomo.exe 到 %LOCALAPPDATA%\PackLeader\proxy\，
 *          Host 托管进程生命周期，随机 secret + 仅监听 127.0.0.1；
 *       2) external：桥接本机已运行的 FlClash / Clash External Controller，不重复起内核。
 *   - 流量接管双开关：
 *       1) proxyPackLeader（默认开启）：动态设置 process.env.HTTP_PROXY/HTTPS_PROXY + NO_PROXY 内网白名单，
 *          配合 Node --use-env-proxy 让海外大模型与 CLI 走代理，内网技能 100% 直连，零断网风险；
 *       2) systemProxy（可选）：操作 Windows HKCU Internet Settings 注册表 + InternetSetOption，
 *          开启前备份原配置，退出/崩溃/重启三道保险自动还原。
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { closeSync, createReadStream, createWriteStream, existsSync, openSync, statSync } from 'node:fs'
import { copyFile, mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createGunzip } from 'node:zlib'
import { killProcessTree } from './proc.ts'
import { registerSecret } from './redact.ts'
import { DEFAULT_UPDATE_FEED_URL } from './updater.ts'

const execFileAsync = promisify(execFile)

export type ProxyMode = 'rule' | 'global' | 'direct'

export interface SubscriptionInfo {
  upload: number
  download: number
  total: number
  expire: number
}

export interface ProxyProfile {
  id: string
  name: string
  type: 'url' | 'file'
  url?: string
  file: string
  updatedAt: number
  info?: SubscriptionInfo
  selectedMap?: Record<string, string>
}

export interface ProxyConfig {
  mode: ProxyMode
  mixedPort: number
  corePath?: string
  tunMode: boolean
  chainEnabled: boolean
  chainLandingGroup: string
  proxyPackLeader: boolean
  systemProxy: boolean
  /** 独立进程与系统托盘常驻：开启后主界面关闭/退出/更新时不终止 Mihomo 进程，并由独立托盘守护接管 */
  independentTray: boolean
  noProxy: string
  customRules: string[]
  activeProfileId?: string
  profiles: ProxyProfile[]
}

export interface ProxyNodeInfo {
  name: string
  type: string
  delay?: number
}

export interface ProxyGroupInfo {
  name: string
  type: string
  now: string
  all: ProxyNodeInfo[]
}

export interface ProxyConnectionItem {
  id: string
  host: string
  network: string
  rule: string
  chains: string[]
  upload: number
  download: number
  start: string
}

export interface ProxyCoreProgress {
  phase: 'resolving' | 'downloading' | 'extracting' | 'done' | 'error'
  percent?: number
  received?: number
  total?: number
  speed?: number
  source?: string
  message: string
}

export interface ProxyStatusPayload {
  running: boolean
  mode: ProxyMode
  coreInstalled: boolean
  corePath: string
  coreVersion?: string
  mixedPort: number
  controllerUrl: string
  proxyUrl: string
  tunMode: boolean
  chainEnabled: boolean
  chainLandingGroup: string
  proxyPackLeader: boolean
  systemProxy: boolean
  independentTray: boolean
  noProxy: string
  customRules: string[]
  activeProfileId: string
  profiles: Array<Omit<ProxyProfile, 'url'> & { hasUrl: boolean; urlMasked?: string }>
  traffic?: { up: number; down: number }
  trafficTotals?: { up: number; down: number }
  logs: string[]
  lastError?: string
}

export const DEFAULT_NO_PROXY =
  '127.0.0.1,localhost,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,*.everhomes.com,47.119.57.113'

export const MIHOMO_ASSET_FILENAME = 'mihomo_windows_amd64.zip'
export const MIHOMO_FALLBACK_VERSION = 'v1.19.36'
const MIN_VALID_GEOIP_BYTES = 64 * 1024

/** 定位软件内置的 GeoIP 数据库资源（优先 gzip 压缩包，其次原始 metadb） */
export function resolveBundledGeoIpSource(): { path: string; gzipped: boolean } | null {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const candidates: Array<{ path: string; gzipped: boolean }> = [
      { path: resolve(here, '..', 'assets', 'geoip.metadb.gz'), gzipped: true },
      { path: resolve(here, '..', 'assets', 'geoip.metadb'), gzipped: false },
      { path: resolve(here, '..', '..', 'assets', 'geoip.metadb.gz'), gzipped: true },
      { path: resolve(here, '..', '..', 'assets', 'geoip.metadb'), gzipped: false },
    ]
    for (const c of candidates) {
      if (existsSync(c.path)) return c
    }
  } catch {
    /* ignore */
  }
  return null
}

/**
 * 若 proxyDataDir 中尚无有效的 geoip.metadb（缺失或上次中断留下的残缺文件 < 64KB），
 * 从软件内置资源自动解压/复制释放，避免无代理环境下 Mihomo 访问 github.com 拉取超时。
 */
export async function ensureBundledGeoIp(
  proxyDataDir: string,
  sourceOverride?: { path: string; gzipped: boolean } | null,
): Promise<{ installed: boolean; source?: string }> {
  const target = join(proxyDataDir, 'geoip.metadb')
  try {
    if (existsSync(target) && statSync(target).size >= MIN_VALID_GEOIP_BYTES) {
      return { installed: false }
    }
  } catch {
    /* ignore */
  }
  const src = sourceOverride === undefined ? resolveBundledGeoIpSource() : sourceOverride
  if (!src || !existsSync(src.path)) return { installed: false }

  await mkdir(proxyDataDir, { recursive: true })
  const tmpPath = join(proxyDataDir, `geoip.metadb.tmp-${Date.now()}-${process.pid}`)
  try {
    if (src.gzipped) {
      await pipeline(createReadStream(src.path), createGunzip(), createWriteStream(tmpPath))
    } else {
      await copyFile(src.path, tmpPath)
    }
    await rename(tmpPath, target)
    return { installed: true, source: src.path }
  } catch (e) {
    await unlink(tmpPath).catch(() => {})
    throw e
  }
}

const DEFAULT_CONFIG: ProxyConfig = {
  mode: 'rule',
  mixedPort: 17890,
  tunMode: false,
  chainEnabled: false,
  chainLandingGroup: 'US',
  proxyPackLeader: true,
  systemProxy: false,
  independentTray: true,
  noProxy: DEFAULT_NO_PROXY,
  customRules: [],
  profiles: [],
}

/** 根据更新服务器地址推导 Mihomo 内核主下载链接（支持 PL_MIHOMO_URL 覆盖） */
export function resolveMihomoDownloadUrl(feedUrl?: string): string {
  const envUrl = process.env.PL_MIHOMO_URL?.trim()
  if (envUrl) return envUrl
  const base = (feedUrl || DEFAULT_UPDATE_FEED_URL).trim()
  try {
    return new URL(MIHOMO_ASSET_FILENAME, base).toString()
  } catch {
    return `http://47.119.57.113:9000/packleader/${MIHOMO_ASSET_FILENAME}`
  }
}

/** 构造多源下载候选清单：优先 PackLeader 更新服务器（国内高速直连），失败自动回退 GitHub 官方最新 Release */
export async function resolveMihomoDownloadCandidates(feedUrl?: string): Promise<string[]> {
  const list: string[] = []
  const primary = resolveMihomoDownloadUrl(feedUrl)
  if (primary) list.push(primary)

  let tag = MIHOMO_FALLBACK_VERSION
  try {
    const r = await fetch('https://github.com/MetaCubeX/mihomo/releases/latest', {
      redirect: 'manual',
      headers: { 'user-agent': 'PackLeader' },
      signal: AbortSignal.timeout(5_000),
    })
    const loc = r.headers.get('location') ?? ''
    const m = /\/tag\/(v[0-9A-Za-z._-]+)$/.exec(loc)
    if (m?.[1]) tag = m[1]
  } catch {
    /* 探测失败直接用内置兜底版本 */
  }

  for (const t of [...new Set([tag, MIHOMO_FALLBACK_VERSION])]) {
    list.push(
      `https://github.com/MetaCubeX/mihomo/releases/download/${t}/mihomo-windows-amd64-compatible-${t}.zip`,
      `https://github.com/MetaCubeX/mihomo/releases/download/${t}/mihomo-windows-amd64-${t}.zip`,
    )
  }
  return [...new Set(list)]
}

/** 解析订阅响应头 Subscription-Userinfo（兼容 upload/download/total/expire） */
export function parseSubscriptionUserinfo(header: string | null | undefined): SubscriptionInfo | undefined {
  if (!header) return undefined
  const map: Record<string, number> = {}
  for (const seg of header.split(';')) {
    const idx = seg.indexOf('=')
    if (idx <= 0) continue
    const k = seg.slice(0, idx).trim().toLowerCase()
    const raw = seg.slice(idx + 1).trim()
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) map[k] = Math.trunc(n)
  }
  if (!('upload' in map) && !('download' in map) && !('total' in map) && !('expire' in map)) return undefined
  return {
    upload: map.upload ?? 0,
    download: map.download ?? 0,
    total: map.total ?? 0,
    expire: map.expire ?? 0,
  }
}

/** 掩码脱敏订阅链接（保留主机名，遮盖路径 token/query） */
export function maskSubscriptionUrl(url?: string): string {
  if (!url) return ''
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}/…`
  } catch {
    return url.length > 24 ? `${url.slice(0, 16)}…` : '***'
  }
}

const OVERRIDE_TOP_KEYS = new Set([
  'port',
  'socks-port',
  'redir-port',
  'tproxy-port',
  'mixed-port',
  'allow-lan',
  'bind-address',
  'mode',
  'external-controller',
  'external-controller-tls',
  'external-controller-unix',
  'external-controller-pipe',
  'secret',
  'tun',
])

export const CHAIN_DIALER_GROUP_NAME = '🚀 前置中转'
export const CHAIN_LANDING_GROUP_NAME = '🔗 链式落地'
const CHAIN_LANDING_PREFIX = '🔗 '
const INFO_PROXY_RE = /Traffic:|Expire:|剩余流量|套餐到期|到期时间|重置|官网/i

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  return s
}

function yamlQuote(s: string): string {
  return JSON.stringify(s)
}

/**
 * 零依赖在原订阅 YAML 的 `proxies:` 与 `proxy-groups:` 中注入链式代理：
 *   本机 → 🚀 前置中转（非落地地区组 + 候选节点） → 🔗 链式落地（克隆落地源组节点并附加 dialer-proxy） → 目标
 * 同时把「🔗 链式落地」插入业务 select 分组（跳过纯地区组防环路）。
 */
function injectChainProxyIntoLines(out: string[], landingSourceGroupRaw: string): void {
  const landingSourceGroup = landingSourceGroupRaw.trim() || 'US'
  const proxiesIdx = out.findIndex((l) => /^proxies\s*:\s*(#.*)?$/i.test(l.trimEnd()))
  const groupsIdx = out.findIndex((l) => /^proxy-groups\s*:\s*(#.*)?$/i.test(l.trimEnd()))
  if (proxiesIdx < 0 || groupsIdx < 0) return

  // 1. 扫描 proxies: 段范围与全部节点（同时兼容单行 {name: ...} 与多行块格式）
  let proxiesEnd = proxiesIdx + 1
  while (proxiesEnd < out.length && !/^[A-Za-z0-9_-]+\s*:/.test(out[proxiesEnd]!)) proxiesEnd++

  interface ParsedProxy {
    name: string
    indent: string
    isFlow: boolean
    lines: string[]
  }
  const parsedProxies: ParsedProxy[] = []
  let proxyIndent = '  '
  for (let i = proxiesIdx + 1; i < proxiesEnd; i++) {
    const line = out[i]!
    const itemMatch = /^(\s*)-\s+(.*)$/.exec(line)
    if (!itemMatch) continue
    const indent = itemMatch[1]!
    const rest = itemMatch[2]!.trim()
    proxyIndent = indent
    if (rest.startsWith('{')) {
      const nm = /(?:\{|,)\s*name\s*:\s*("([^"\\]|\\.)*"|'[^']*'|[^,}]+)/.exec(rest)
      const name = nm ? unquoteYamlScalar(nm[1]!) : ''
      if (name && !name.startsWith(CHAIN_LANDING_PREFIX)) {
        parsedProxies.push({ name, indent, isFlow: true, lines: [line] })
      }
      continue
    }
    // 多行块节点
    const blockLines = [line]
    let j = i + 1
    while (j < proxiesEnd) {
      const next = out[j]!
      if (next.trim() && !next.startsWith(`${indent} `) && !next.startsWith(`${indent}\t`)) break
      if (new RegExp(`^${indent}-\\s`).test(next)) break
      blockLines.push(next)
      j++
    }
    let name = ''
    for (const bl of blockLines) {
      const nm = /^\s*(?:-\s+)?name\s*:\s*(.+)$/.exec(bl)
      if (nm) {
        name = unquoteYamlScalar(nm[1]!)
        break
      }
    }
    if (name && !name.startsWith(CHAIN_LANDING_PREFIX)) {
      parsedProxies.push({ name, indent, isFlow: false, lines: blockLines })
    }
    i = j - 1
  }
  if (!parsedProxies.length) return

  // 2. 扫描 proxy-groups: 段范围与各策略组结构
  let groupsEnd = groupsIdx + 1
  while (groupsEnd < out.length && !/^[A-Za-z0-9_-]+\s*:/.test(out[groupsEnd]!)) groupsEnd++

  interface ParsedGroup {
    name: string
    type: string
    start: number
    end: number
    proxiesHeaderIdx: number
    proxyItemIndent: string
    members: string[]
  }
  const parsedGroups: ParsedGroup[] = []
  let groupIndent = '  '
  for (let i = groupsIdx + 1; i < groupsEnd; i++) {
    const line = out[i]!
    const gm = /^(\s*)-\s+name\s*:\s*(.+)$/.exec(line)
    if (!gm) continue
    const indent = gm[1]!
    groupIndent = indent
    const name = unquoteYamlScalar(gm[2]!)
    let j = i + 1
    while (j < groupsEnd) {
      const next = out[j]!
      if (new RegExp(`^${indent}-\\s`).test(next)) break
      j++
    }
    let type = ''
    let proxiesHeaderIdx = -1
    let proxyItemIndent = `${indent}    `
    const members: string[] = []
    let inMembers = false
    for (let k = i; k < j; k++) {
      const gl = out[k]!
      const tm = /^\s*type\s*:\s*(.+)$/.exec(gl)
      if (tm) {
        type = unquoteYamlScalar(tm[1]!).toLowerCase()
        inMembers = false
        continue
      }
      if (/^\s*proxies\s*:\s*(#.*)?$/.test(gl)) {
        proxiesHeaderIdx = k
        inMembers = true
        continue
      }
      if (inMembers) {
        const mm = /^(\s*)-\s+(.+)$/.exec(gl)
        if (mm) {
          proxyItemIndent = mm[1]!
          members.push(unquoteYamlScalar(mm[2]!))
        } else if (gl.trim() && !/^\s*#/.test(gl)) {
          inMembers = false
        }
      }
    }
    parsedGroups.push({ name, type, start: i, end: j, proxiesHeaderIdx, proxyItemIndent, members })
    i = j - 1
  }

  const proxyByName = new Map<string, ParsedProxy>()
  for (const p of parsedProxies) proxyByName.set(p.name, p)

  // 3. 确定落地源节点集合（优先从指定分组读取，找不到则按关键词匹配）
  const srcGroup = parsedGroups.find((g) => g.name.toLowerCase() === landingSourceGroup.toLowerCase())
  const sourceNodeNames: string[] = []
  if (srcGroup && srcGroup.members.length) {
    for (const m of srcGroup.members) {
      if (proxyByName.has(m) && !sourceNodeNames.includes(m)) sourceNodeNames.push(m)
    }
  } else {
    const kw = landingSourceGroup.toLowerCase()
    for (const p of parsedProxies) {
      if (INFO_PROXY_RE.test(p.name)) continue
      const low = p.name.toLowerCase()
      if (low.includes(kw) || (kw === 'us' && /united states|美国|🇺🇸/.test(low))) {
        sourceNodeNames.push(p.name)
      }
    }
  }
  if (!sourceNodeNames.length) return

  // 4. 克隆落地节点并附加 dialer-proxy: "🚀 前置中转"
  const clonedLines: string[] = []
  const landingNames: string[] = []
  const sourceNodeSet = new Set(sourceNodeNames)
  for (const srcName of sourceNodeNames) {
    const p = proxyByName.get(srcName)
    if (!p) continue
    const newName = `${CHAIN_LANDING_PREFIX}${srcName}`
    landingNames.push(newName)
    if (p.isFlow) {
      const raw = p.lines[0]!
      const replacedName = raw.replace(
        /(\{|,)(\s*name\s*:\s*)("([^"\\]|\\.)*"|'[^']*'|[^,}]+)/,
        `$1$2${yamlQuote(newName)}`,
      )
      const closeIdx = replacedName.lastIndexOf('}')
      if (closeIdx > 0) {
        const cleaned = replacedName
          .slice(0, closeIdx)
          .replace(/,\s*dialer-proxy\s*:\s*("([^"\\]|\\.)*"|'[^']*'|[^,}]+)/g, '')
        clonedLines.push(`${cleaned}, dialer-proxy: ${yamlQuote(CHAIN_DIALER_GROUP_NAME)}}`)
      }
    } else {
      const clonedBlock = p.lines
        .filter((l) => !/^\s*dialer-proxy\s*:/.test(l))
        .map((l) => l.replace(/^(\s*(?:-\s+)?name\s*:\s*).+$/, `$1${yamlQuote(newName)}`))
      const fieldIndent = `${p.indent}  `
      clonedBlock.push(`${fieldIndent}dialer-proxy: ${yamlQuote(CHAIN_DIALER_GROUP_NAME)}`)
      clonedLines.push(...clonedBlock)
    }
  }
  if (!landingNames.length) return

  // 5. 构造前置中转候选（非落地地区组 + 过滤掉落地源与信息假节点的单节点）
  const regionNames = new Set(['HK', 'JP', 'SG', 'TW', 'US', landingSourceGroup.toUpperCase()])
  const availableRegionGroups = parsedGroups
    .filter((g) => g.name.toLowerCase() !== landingSourceGroup.toLowerCase() && regionNames.has(g.name.toUpperCase()))
    .map((g) => g.name)
  const dialerSingleNodes = parsedProxies
    .filter((p) => !sourceNodeSet.has(p.name) && !INFO_PROXY_RE.test(p.name))
    .map((p) => p.name)
  const dialerCandidates = [...new Set([...availableRegionGroups, ...dialerSingleNodes])]
  if (!dialerCandidates.length) return

  // 6. 反向从后往前修改 out 数组（保证前面行号不漂移）
  // 6a. 在业务 select 分组（跳过纯地区组防环路）的 proxies 列表第 1 位插入「🔗 链式落地」
  const businessInserts: Array<{ at: number; line: string }> = []
  for (const g of parsedGroups) {
    if (g.type !== 'select' || g.proxiesHeaderIdx < 0) continue
    if (regionNames.has(g.name.toUpperCase())) continue
    if (g.name === CHAIN_DIALER_GROUP_NAME || g.name === CHAIN_LANDING_GROUP_NAME) continue
    if (g.members.includes(CHAIN_LANDING_GROUP_NAME)) continue
    // 保留第 0 项作为默认选中，插在索引 1（第 1 条成员之后）
    const insertLineIdx = g.members.length > 0 ? g.proxiesHeaderIdx + 2 : g.proxiesHeaderIdx + 1
    businessInserts.push({ at: insertLineIdx, line: `${g.proxyItemIndent}- ${yamlQuote(CHAIN_LANDING_GROUP_NAME)}` })
  }
  businessInserts.sort((a, b) => b.at - a.at)
  for (const ins of businessInserts) {
    out.splice(ins.at, 0, ins.line)
  }

  // 6b. 在 proxy-groups: 顶部插入「🔗 链式落地」与「🚀 前置中转」两个策略组
  const newGroupsIdx = out.findIndex((l) => /^proxy-groups\s*:\s*(#.*)?$/i.test(l.trimEnd()))
  const fIndent = `${groupIndent}  `
  const mIndent = `${groupIndent}    `
  const chainGroupsLines = [
    `${groupIndent}- name: ${yamlQuote(CHAIN_LANDING_GROUP_NAME)}`,
    `${fIndent}type: select`,
    `${fIndent}proxies:`,
    ...landingNames.map((n) => `${mIndent}- ${yamlQuote(n)}`),
    `${groupIndent}- name: ${yamlQuote(CHAIN_DIALER_GROUP_NAME)}`,
    `${fIndent}type: select`,
    `${fIndent}proxies:`,
    ...dialerCandidates.map((n) => `${mIndent}- ${yamlQuote(n)}`),
  ]
  if (newGroupsIdx >= 0) {
    out.splice(newGroupsIdx + 1, 0, ...chainGroupsLines)
  }

  // 6c. 在 proxies: 段末尾追加克隆后的落地节点（再次定位 proxiesEnd，确保不越界）
  const newProxiesIdx = out.findIndex((l) => /^proxies\s*:\s*(#.*)?$/i.test(l.trimEnd()))
  if (newProxiesIdx >= 0) {
    let insertAt = newProxiesIdx + 1
    while (insertAt < out.length && !/^[A-Za-z0-9_-]+\s*:/.test(out[insertAt]!)) insertAt++
    out.splice(insertAt, 0, ...clonedLines)
  }
}

/**
 * 零依赖安全合成 Mihomo runtime.yaml：
 *   - 剥离原订阅里可能劫持端口/LAN/控制器的顶层键；
 *   - 注入受控的 127.0.0.1 mixed-port / external-controller / 随机 secret / mode；
 *   - 可选注入链式代理（🚀 前置中转 → 🔗 链式落地）；
 *   - 将用户自定义前置规则插入 `rules:` 顶部，完整保留原 YAML 复杂锚点与策略组。
 */
export function buildRuntimeYaml(
  rawYaml: string,
  opts: {
    mixedPort: number
    controllerAddr: string
    secret: string
    mode: ProxyMode
    dnsPort?: number
    tunMode?: boolean
    chainEnabled?: boolean
    chainLandingGroup?: string
    customRules?: string[]
  },
): string {
  const cleanRaw = rawYaml.replace(/^\uFEFF/, '')
  const lines = cleanRaw.split(/\r?\n/)
  const out: string[] = []
  let skippingBlock = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const topMatch = /^([A-Za-z0-9_-]+)\s*:/.exec(line)
    if (topMatch) {
      const key = topMatch[1]!.toLowerCase()
      if (OVERRIDE_TOP_KEYS.has(key)) {
        skippingBlock = true
        continue
      }
      skippingBlock = false
    } else if (skippingBlock) {
      if (line.trim() === '' || /^\s+/.test(line)) continue
      skippingBlock = false
    }
    out.push(line)
  }

  const header = [
    '# Generated by PackLeader ProxyManager (do not edit manually)',
    `mixed-port: ${opts.mixedPort}`,
    'allow-lan: false',
    'bind-address: 127.0.0.1',
    `mode: ${opts.mode}`,
    `external-controller: ${opts.controllerAddr}`,
    `secret: ${JSON.stringify(opts.secret)}`,
  ]

  if (opts.tunMode) {
    header.push(
      'tun:',
      '  enable: true',
      '  device: PackLeader',
      '  stack: system',
      '  auto-route: true',
      '  auto-detect-interface: true',
      '  dns-hijack:',
      '    - any:53',
      '    - tcp://any:53',
      '  route-exclude-address:',
      '    - 10.0.0.0/8',
      '    - 172.16.0.0/12',
      '    - 192.168.0.0/16',
      '    - 127.0.0.0/8',
    )
    // TUN 劫持 53 端口依赖 dns.enable=true；若原订阅未开启 DNS，自动补齐一套安全的 fake-ip DNS
    const dnsIdx = out.findIndex((l) => /^dns\s*:/i.test(l))
    let dnsEnabled = false
    if (dnsIdx >= 0) {
      for (let j = dnsIdx + 1; j < out.length; j++) {
        const probe = out[j]!
        if (/^[A-Za-z0-9_-]+\s*:/.test(probe)) break
        if (/^\s+enable\s*:\s*true\b/i.test(probe)) {
          dnsEnabled = true
          break
        }
      }
    }
    if (!dnsEnabled) {
      if (dnsIdx >= 0) {
        let endIdx = dnsIdx + 1
        while (endIdx < out.length && !/^[A-Za-z0-9_-]+\s*:/.test(out[endIdx]!)) endIdx++
        out.splice(dnsIdx, endIdx - dnsIdx)
      }
      header.push(
        'dns:',
        '  enable: true',
        ...(opts.dnsPort ? [`  listen: 127.0.0.1:${opts.dnsPort}`] : []),
        '  enhanced-mode: fake-ip',
        '  fake-ip-range: 198.18.0.1/16',
        '  default-nameserver:',
        '    - 223.5.5.5',
        '    - 119.29.29.29',
        '  nameserver:',
        '    - 223.5.5.5',
        '    - 119.29.29.29',
        '  fallback:',
        '    - 1.1.1.1',
        '    - 8.8.8.8',
        '  fake-ip-filter:',
        '    - "*.lan"',
        '    - "*.local"',
        '    - "+.everhomes.com"',
        '    - "+.zuolin.com"',
      )
    }
  }
  header.push('')

  // 避开原订阅自带的固定 dns.listen 端口（如 127.0.0.1:7874 / :53 / :1053），防止与本机 FlClash/Clash 冲突
  if (opts.dnsPort) {
    const dnsIdx = out.findIndex((l) => /^dns\s*:\s*(#.*)?$/i.test(l.trimEnd()))
    if (dnsIdx >= 0) {
      let dnsEnd = dnsIdx + 1
      while (dnsEnd < out.length && !/^[A-Za-z0-9_-]+\s*:/.test(out[dnsEnd]!)) dnsEnd++
      let oldPort = ''
      for (let j = dnsIdx + 1; j < dnsEnd; j++) {
        const lm = /^(\s+listen\s*:\s*)(.+)$/.exec(out[j]!)
        if (lm) {
          const val = unquoteYamlScalar(lm[2]!.split('#')[0]!.trim())
          const pm = /:(\d+)$/.exec(val)
          if (pm?.[1]) oldPort = pm[1]
          out[j] = `${lm[1]}127.0.0.1:${opts.dnsPort}`
          break
        }
      }
      if (oldPort && oldPort !== String(opts.dnsPort)) {
        const refRe = new RegExp(`(127\\.0\\.0\\.1|localhost):${oldPort}\\b`, 'gi')
        for (let j = dnsIdx + 1; j < dnsEnd; j++) {
          if (/^\s+listen\s*:/.test(out[j]!)) continue
          if (refRe.test(out[j]!)) {
            out[j] = out[j]!.replace(refRe, `$1:${opts.dnsPort}`)
          }
        }
      }
    }
  }

  if (opts.chainEnabled) {
    injectChainProxyIntoLines(out, opts.chainLandingGroup || 'US')
  }

  const rules = (opts.customRules ?? [])
    .map((r) => r.trim().replace(/^-\s*/, '').trim())
    .filter((r) => r && !r.startsWith('#'))
  if (rules.length > 0) {
    const rulesIdx = out.findIndex((l) => /^rules\s*:\s*(#.*)?$/i.test(l.trimEnd()))
    if (rulesIdx >= 0) {
      // 必须严格对齐原订阅 `rules:` 下首条规则的缩进（不少机场订阅用 1 空格 `" - "` 或 0 空格 `"- "`），
      // 混用缩进会导致 Mihomo 的 yaml.v3 直接报 did not find expected key
      let indent = '  '
      for (let j = rulesIdx + 1; j < out.length; j++) {
        const probe = out[j]!
        if (!probe.trim() || /^\s*#/.test(probe)) continue
        const m = /^(\s*)-\s/.exec(probe)
        if (m) indent = m[1]!
        break
      }
      const ruleLines = rules.map((r) => `${indent}- ${r}`)
      out.splice(rulesIdx + 1, 0, ...ruleLines)
    } else {
      const ruleLines = rules.map((r) => `  - ${r}`)
      out.push('', 'rules:', ...ruleLines, '  - MATCH,DIRECT')
    }
  }

  return `${header.join('\n')}${out.join('\n')}\n`
}

/** 构造注入给 Node / CLI 子进程的环境变量补丁 */
export function buildProxyEnvPatch(
  proxyUrl: string | null,
  noProxy: string,
): { HTTP_PROXY?: string; HTTPS_PROXY?: string; ALL_PROXY?: string; NO_PROXY?: string } {
  if (!proxyUrl) return {}
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    NO_PROXY: noProxy || DEFAULT_NO_PROXY,
  }
}

function localProxyDir(): string {
  const base = process.env.LOCALAPPDATA?.trim() || join(process.env.USERPROFILE || process.cwd(), 'AppData', 'Local')
  return join(base, 'PackLeader', 'proxy')
}

export function sysProxyBackupFile(): string {
  return join(localProxyDir(), 'sysproxy-backup.json')
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((ok) => {
    const srv = createServer()
    srv.unref()
    srv.once('error', () => ok(false))
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => ok(true))
    })
  })
}

async function isUdpPortFree(port: number): Promise<boolean> {
  return new Promise((ok) => {
    const sock = createSocket('udp4')
    sock.unref()
    sock.once('error', () => {
      try {
        sock.close()
      } catch {
        /* ignore */
      }
      ok(false)
    })
    sock.bind(port, '127.0.0.1', () => {
      sock.close(() => ok(true))
    })
  })
}

async function pickFreePort(preferred: number, checkUdp = false): Promise<number> {
  for (let p = preferred; p < preferred + 20; p++) {
    if ((await isPortFree(p)) && (!checkUdp || (await isUdpPortFree(p)))) return p
  }
  return new Promise((ok, fail) => {
    const srv = createServer()
    srv.unref()
    srv.once('error', fail)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : preferred
      srv.close(() => ok(port))
    })
  })
}

/** 跨权限检测 PID 是否仍存活（Windows 非管理员向管理员进程发信号 0 会抛 EPERM，说明进程仍存活；ESRCH 表示已退出） */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** 直连本地 HTTP（使用 node:http，彻底免疫 --use-env-proxy / HTTP_PROXY 劫持 127.0.0.1） */
function localHttpRequest(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number },
): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const u = new URL(urlStr)
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: u.port ? Number(u.port) : 80,
        path: `${u.pathname}${u.search}`,
        method: opts.method ?? 'GET',
        headers: opts.headers,
        timeout: opts.timeoutMs ?? 8_000,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error(`Controller request timeout (${opts.timeoutMs ?? 8_000}ms)`))
    })
    req.on('error', rejectReq)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

/** 构造 Windows ProxyOverride 字符串（分号分隔） */
function toWindowsProxyOverride(noProxy: string): string {
  const items = noProxy
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => x.replace(/\/(8|12|16|24)$/, '.*').replace(/\.0\.\*$/, '.*'))
  if (!items.includes('<local>')) items.push('<local>')
  return [...new Set(items)].join(';')
}

async function applyWindowsSystemProxy(enable: boolean, proxyHostPort?: string, noProxy?: string): Promise<void> {
  if (process.platform !== 'win32') return
  const backupPath = sysProxyBackupFile()
  await mkdir(dirname(backupPath), { recursive: true })
  const regKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

  if (enable && proxyHostPort) {
    // 首次接管前备份用户原系统代理设置
    if (!existsSync(backupPath)) {
      const readPs = [
        `$p = Get-ItemProperty -Path '${regKey}' -ErrorAction SilentlyContinue`,
        '[pscustomobject]@{ proxyEnable = [int]($p.ProxyEnable); proxyServer = [string]($p.ProxyServer); proxyOverride = [string]($p.ProxyOverride) } | ConvertTo-Json -Compress',
      ].join('; ')
      try {
        const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', readPs], {
          windowsHide: true,
          timeout: 8_000,
        })
        const parsed = JSON.parse(stdout.trim() || '{}') as Record<string, unknown>
        await writeFile(
          backupPath,
          JSON.stringify({ ...parsed, managedServer: proxyHostPort, savedAt: Date.now() }, null, 2),
          'utf8',
        )
      } catch {
        /* 备份失败也继续写一个默认关闭的兜底记录 */
        await writeFile(
          backupPath,
          JSON.stringify({ proxyEnable: 0, proxyServer: '', proxyOverride: '', managedServer: proxyHostPort, savedAt: Date.now() }, null, 2),
          'utf8',
        )
      }
    }
    const ov = toWindowsProxyOverride(noProxy || DEFAULT_NO_PROXY).replace(/'/g, "''")
    const srv = proxyHostPort.replace(/'/g, "''")
    const ps = [
      `Set-ItemProperty -Path '${regKey}' -Name ProxyEnable -Value 1 -Type DWord`,
      `Set-ItemProperty -Path '${regKey}' -Name ProxyServer -Value '${srv}'`,
      `Set-ItemProperty -Path '${regKey}' -Name ProxyOverride -Value '${ov}'`,
      `Add-Type -Namespace PLWinInet -Name Native -MemberDefinition '[System.Runtime.InteropServices.DllImport("wininet.dll")] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);'`,
      '[PLWinInet.Native]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null',
      '[PLWinInet.Native]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null',
    ].join('; ')
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 10_000 })
    return
  }

  // 关闭/还原系统代理
  let prevEnable = 0
  let prevServer = ''
  let prevOverride = ''
  if (existsSync(backupPath)) {
    try {
      const b = JSON.parse(await readFile(backupPath, 'utf8')) as Record<string, unknown>
      prevEnable = Number(b.proxyEnable) ? 1 : 0
      prevServer = String(b.proxyServer ?? '')
      prevOverride = String(b.proxyOverride ?? '')
    } catch {
      /* ignore */
    }
    await unlink(backupPath).catch(() => {})
  }
  const ps = [
    `Set-ItemProperty -Path '${regKey}' -Name ProxyEnable -Value ${prevEnable} -Type DWord`,
    prevServer
      ? `Set-ItemProperty -Path '${regKey}' -Name ProxyServer -Value '${prevServer.replace(/'/g, "''")}'`
      : `Remove-ItemProperty -Path '${regKey}' -Name ProxyServer -ErrorAction SilentlyContinue`,
    prevOverride
      ? `Set-ItemProperty -Path '${regKey}' -Name ProxyOverride -Value '${prevOverride.replace(/'/g, "''")}'`
      : `Remove-ItemProperty -Path '${regKey}' -Name ProxyOverride -ErrorAction SilentlyContinue`,
    `Add-Type -Namespace PLWinInet -Name Native -MemberDefinition '[System.Runtime.InteropServices.DllImport("wininet.dll")] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);'`,
    '[PLWinInet.Native]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null',
    '[PLWinInet.Native]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null',
  ].join('; ')
  await execFileAsync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 10_000 }).catch(() => {})
}

export interface ProxyDaemonSession {
  runId: string
  pid: number
  mixedPort: number
  controllerUrl: string
  secret: string
  stopSigPath: string
  logPath: string
  errPath: string
  tunMode: boolean
  mode: ProxyMode
  appExe?: string
  startedAt: number
}

export class ProxyManager {
  readonly dataDir: string
  readonly proxyDataDir: string
  readonly profilesDir: string
  readonly stateFile: string
  readonly daemonSessionFile: string
  readonly keepAliveFlagFile: string
  readonly trayStopSigFile: string
  private coreVersion = ''

  private cfg: ProxyConfig = { ...DEFAULT_CONFIG, customRules: [], profiles: [] }
  private child: ChildProcess | null = null
  private elevatedPid: number | null = null
  private elevatedStopFile = ''
  private activeRunId = ''
  private activeLogPath = ''
  private activeErrPath = ''
  private readLogOffset = 0
  private readErrOffset = 0
  private running = false
  private activeMixedPort = 17890
  private activeControllerUrl = ''
  private activeSecret = ''
  private logs: string[] = []
  private lastError = ''
  private envBackup: { HTTP_PROXY?: string; HTTPS_PROXY?: string; ALL_PROXY?: string; NO_PROXY?: string } | null = null
  private sysProxyApplied = false

  constructor(dataDir: string) {
    this.dataDir = resolve(dataDir)
    this.proxyDataDir = join(this.dataDir, 'proxy')
    this.profilesDir = join(this.proxyDataDir, 'profiles')
    this.stateFile = join(this.proxyDataDir, 'state.json')
    this.daemonSessionFile = join(this.proxyDataDir, 'daemon-session.json')
    this.keepAliveFlagFile = join(this.proxyDataDir, 'keep-alive.flag')
    this.trayStopSigFile = join(this.proxyDataDir, 'tray-stop.sig')
  }

  private pushLog(line: string): void {
    const clean = line.trim()
    if (!clean) return
    this.logs.push(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${clean}`)
    if (this.logs.length > 120) this.logs.splice(0, this.logs.length - 120)
  }

  private registerSecrets(): void {
    for (const p of this.cfg.profiles) {
      if (p.url) registerSecret(p.url)
    }
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.stateFile, 'utf8')) as Partial<ProxyConfig>
      this.cfg = {
        ...DEFAULT_CONFIG,
        ...raw,
        mode: raw.mode === 'global' || raw.mode === 'direct' ? raw.mode : 'rule',
        mixedPort: typeof raw.mixedPort === 'number' && raw.mixedPort > 1024 && raw.mixedPort < 65535 ? raw.mixedPort : 17890,
        tunMode: raw.tunMode === true,
        chainEnabled: raw.chainEnabled === true,
        chainLandingGroup: typeof raw.chainLandingGroup === 'string' && raw.chainLandingGroup.trim() ? raw.chainLandingGroup.trim() : 'US',
        proxyPackLeader: raw.proxyPackLeader !== false,
        systemProxy: raw.systemProxy === true,
        independentTray: raw.independentTray !== false,
        noProxy: typeof raw.noProxy === 'string' && raw.noProxy.trim() ? raw.noProxy.trim() : DEFAULT_NO_PROXY,
        customRules: Array.isArray(raw.customRules) ? raw.customRules.map(String).filter(Boolean) : [],
        profiles: Array.isArray(raw.profiles) ? raw.profiles : [],
      }
      this.registerSecrets()
    } catch {
      this.cfg = { ...DEFAULT_CONFIG, customRules: [], profiles: [] }
    }
    const reattached = await this.tryReattachDaemon()
    if (!reattached) {
      await this.recoverStaleSystemProxy()
    }
  }

  /** 启动时尝试无缝接管上次退出/更新后仍在后台独立运行的 Mihomo 守护进程 */
  private async tryReattachDaemon(): Promise<boolean> {
    if (!existsSync(this.daemonSessionFile)) return false
    try {
      const sess = JSON.parse(await readFile(this.daemonSessionFile, 'utf8')) as Partial<ProxyDaemonSession>
      if (!sess.controllerUrl || typeof sess.mixedPort !== 'number') return false
      this.activeControllerUrl = sess.controllerUrl
      this.activeSecret = sess.secret ?? ''
      await this.apiFetch('/version', undefined, 1_200)

      // Controller 存活：无缝恢复全部运行态与停止句柄（无需重启内核、无需重弹 UAC）
      this.running = true
      this.activeMixedPort = sess.mixedPort
      this.activeRunId = sess.runId ?? ''
      this.elevatedPid = typeof sess.pid === 'number' && sess.pid > 0 ? sess.pid : null
      this.elevatedStopFile = sess.stopSigPath ?? ''
      this.activeLogPath = sess.logPath ?? ''
      this.activeErrPath = sess.errPath ?? ''
      this.readLogOffset = 0
      this.readErrOffset = 0
      this.sysProxyApplied = this.cfg.systemProxy
      await this.pullFileLogsIncremental()
      this.applyEnvProxy()
      await this.syncKeepAliveState()
      this.pushLog(`已无缝重连后台独立运行的 Mihomo 代理进程（127.0.0.1:${this.activeMixedPort}）`)
      return true
    } catch {
      this.activeControllerUrl = ''
      this.activeSecret = ''
      await unlink(this.daemonSessionFile).catch(() => {})
      await unlink(this.keepAliveFlagFile).catch(() => {})
      return false
    }
  }

  private async pullFileLogsIncremental(): Promise<boolean> {
    let sawFatal = false
    const MAX_TAIL_BYTES = 32 * 1024
    for (const [p, isErr] of [
      [this.activeLogPath, false],
      [this.activeErrPath, true],
    ] as const) {
      if (!p) continue
      let fileSize = 0
      try {
        fileSize = (await stat(p)).size
      } catch {
        continue
      }
      const prevByteOffset = isErr ? this.readErrOffset : this.readLogOffset
      if (fileSize <= prevByteOffset) {
        if (fileSize < prevByteOffset) {
          // 日志文件被截断或轮转
          if (isErr) this.readErrOffset = 0
          else this.readLogOffset = 0
        }
        continue
      }
      // 首次接管或新增超过 32KB 时仅读取末尾 32KB，避免整文件 readFile + split 阻塞事件循环
      const startByte = Math.max(prevByteOffset, fileSize - MAX_TAIL_BYTES)
      const toRead = fileSize - startByte
      let chunkText = ''
      try {
        const fh = await open(p, 'r')
        try {
          const buf = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await fh.read(buf, 0, toRead, startByte)
          chunkText = buf.subarray(0, bytesRead).toString('utf8')
        } finally {
          await fh.close()
        }
      } catch {
        continue
      }
      if (isErr) this.readErrOffset = fileSize
      else this.readLogOffset = fileSize
      if (!chunkText) continue
      const lines = chunkText.split(/\r?\n/)
      // 若从文件中间截断读取，丢弃首行残缺片段
      if (startByte > prevByteOffset && lines.length > 1) lines.shift()
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line) continue
        this.pushLog(line)
        if (/level=fatal/i.test(line)) sawFatal = true
      }
    }
    return sawFatal
  }

  private resolveLauncherAppExe(): string {
    try {
      const here = dirname(fileURLToPath(import.meta.url))
      const repoOrAppRoot = resolve(here, '..', '..')
      const candidates = [
        join(repoOrAppRoot, 'PackLeader.exe'),
        join(repoOrAppRoot, 'desk', 'PackLeaderDesk.exe'),
        join(repoOrAppRoot, 'build', 'out', 'PackLeaderDesk.exe'),
      ]
      for (const c of candidates) {
        if (existsSync(c)) return c
      }
    } catch {
      /* ignore */
    }
    return ''
  }

  private async writeDaemonSession(): Promise<void> {
    if (!this.running || !this.activeControllerUrl) return
    const payload: ProxyDaemonSession = {
      runId: this.activeRunId,
      pid: this.elevatedPid ?? this.child?.pid ?? 0,
      mixedPort: this.activeMixedPort,
      controllerUrl: this.activeControllerUrl,
      secret: this.activeSecret,
      stopSigPath: this.elevatedStopFile,
      logPath: this.activeLogPath,
      errPath: this.activeErrPath,
      tunMode: this.cfg.tunMode,
      mode: this.cfg.mode,
      appExe: this.resolveLauncherAppExe(),
      startedAt: Date.now(),
    }
    await mkdir(this.proxyDataDir, { recursive: true })
    await writeFile(this.daemonSessionFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  }

  /** 同步独立保活标记与独立系统托盘守护进程（PackLeaderProxyTray.exe） */
  private async syncKeepAliveState(): Promise<void> {
    await mkdir(this.proxyDataDir, { recursive: true })
    if (this.cfg.independentTray) {
      await writeFile(this.keepAliveFlagFile, '1\n', 'utf8').catch(() => {})
      if (this.running) {
        await this.writeDaemonSession()
        await this.launchIndependentTray()
      }
    } else {
      await unlink(this.keepAliveFlagFile).catch(() => {})
      if (existsSync(this.proxyDataDir)) {
        await writeFile(this.trayStopSigFile, 'stop\n', 'utf8').catch(() => {})
      }
    }
  }

  private async ensureIndependentTrayBinary(): Promise<string> {
    if (process.platform !== 'win32') return ''
    const targetDir = localProxyDir()
    await mkdir(targetDir, { recursive: true })
    const targetExe = join(targetDir, 'PackLeaderProxyTray.exe')

    try {
      const here = dirname(fileURLToPath(import.meta.url))
      const repoOrAppRoot = resolve(here, '..', '..')
      const prebuiltCandidates = [
        join(repoOrAppRoot, 'desk', 'PackLeaderProxyTray.exe'),
        join(repoOrAppRoot, 'build', 'out', 'PackLeaderProxyTray.exe'),
      ]
      for (const srcExe of prebuiltCandidates) {
        if (!existsSync(srcExe)) continue
        const needCopy =
          !existsSync(targetExe) ||
          statSync(srcExe).mtimeMs > statSync(targetExe).mtimeMs + 500 ||
          statSync(srcExe).size !== statSync(targetExe).size
        if (needCopy) {
          await copyFile(srcExe, targetExe).catch(() => {})
        }
        if (existsSync(targetExe)) return targetExe
      }

      // 开发模式兜底：若未预先执行 build-desk.ps1，直接调用系统内置 .NET 4.8 csc.exe 秒编到 localProxyDir
      const csSrc = join(repoOrAppRoot, 'build', 'proxy-tray.cs')
      const csc = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
      if (existsSync(csSrc) && existsSync(csc)) {
        const needCompile = !existsSync(targetExe) || statSync(csSrc).mtimeMs > statSync(targetExe).mtimeMs
        if (needCompile) {
          await execFileAsync(
            csc,
            [
              '/nologo',
              '/target:winexe',
              '/codepage:65001',
              '/platform:x64',
              '/optimize+',
              `/out:${targetExe}`,
              '/r:System.dll',
              '/r:System.Core.dll',
              '/r:System.Drawing.dll',
              '/r:System.Windows.Forms.dll',
              csSrc,
            ],
            { windowsHide: true, timeout: 15_000 },
          )
        }
        if (existsSync(targetExe)) return targetExe
      }
    } catch {
      /* 编译或正在运行导致目标 exe 被占用时，直接复用已有 targetExe */
    }
    return existsSync(targetExe) ? targetExe : ''
  }

  private async launchIndependentTray(): Promise<void> {
    if (process.platform !== 'win32' || process.env.NODE_TEST_CONTEXT) return
    const exe = await this.ensureIndependentTrayBinary()
    if (!exe) return
    await unlink(this.trayStopSigFile).catch(() => {})
    try {
      const trayChild = spawn(exe, ['--dir', this.proxyDataDir], {
        cwd: dirname(exe),
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      })
      trayChild.unref()
    } catch {
      /* ignore */
    }
  }

  private async save(): Promise<void> {
    await mkdir(this.proxyDataDir, { recursive: true })
    await writeFile(this.stateFile, `${JSON.stringify(this.cfg, null, 2)}\n`, 'utf8')
    this.registerSecrets()
  }

  /** 启动自愈：若上次异常退出残留了指向死端口的系统代理备份，自动还原防止断网 */
  async recoverStaleSystemProxy(): Promise<void> {
    if (process.platform !== 'win32') return
    const backupPath = sysProxyBackupFile()
    if (!existsSync(backupPath)) return
    try {
      const b = JSON.parse(await readFile(backupPath, 'utf8')) as { managedServer?: string }
      const portStr = String(b.managedServer ?? '').split(':')[1]
      const port = Number(portStr)
      if (!port || (await isPortFree(port))) {
        await applyWindowsSystemProxy(false)
      }
    } catch {
      await applyWindowsSystemProxy(false)
    }
  }

  resolveCoreBinary(): string {
    const custom = (this.cfg.corePath ?? '').trim()
    if (custom && existsSync(custom)) return custom
    const managed = join(localProxyDir(), process.platform === 'win32' ? 'mihomo.exe' : 'mihomo')
    if (existsSync(managed)) return managed
    return ''
  }

  async installCore(
    feedUrl?: string,
    onProgress?: (p: ProxyCoreProgress) => void,
  ): Promise<{ ok: boolean; path?: string; message: string }> {
    const existing = this.resolveCoreBinary()
    if (existing) return { ok: true, path: existing, message: `已就绪：${existing}` }
    onProgress?.({ phase: 'resolving', message: '正在获取 Mihomo 内核下载地址…' })
    const candidates = await resolveMihomoDownloadCandidates(feedUrl)
    const dir = localProxyDir()
    await mkdir(dir, { recursive: true })
    const tmpZip = join(dir, `mihomo-dl-${Date.now()}.zip`)
    const targetExe = join(dir, 'mihomo.exe')
    let downloadedUrl = ''
    let downloadedSource = ''
    let downloadedBytes = 0
    let lastErr = ''
    const labelOf = (u: string): string => {
      try {
        const host = new URL(u).host
        return host.includes('github.com') ? 'GitHub 官方' : host
      } catch {
        return '下载源'
      }
    }
    try {
      for (const url of candidates) {
        const source = labelOf(url)
        this.pushLog(`尝试下载 Mihomo 内核：${url}`)
        onProgress?.({
          phase: 'downloading',
          percent: 0,
          received: 0,
          source,
          message: `正在连接 ${source}…`,
        })
        try {
          const resp = await fetch(url, {
            headers: { 'user-agent': 'PackLeader' },
            signal: AbortSignal.timeout(120_000),
          })
          if (!resp.ok || !resp.body) {
            lastErr = `HTTP ${resp.status} (${url})`
            continue
          }
          const rawLen = Number(resp.headers.get('content-length') || 0)
          const total = Number.isFinite(rawLen) && rawLen > 0 ? rawLen : 0
          const startedAt = Date.now()
          let received = 0
          let lastEmit = 0
          onProgress?.({
            phase: 'downloading',
            percent: total > 0 ? 0 : undefined,
            received: 0,
            total: total || undefined,
            speed: 0,
            source,
            message: `正在下载 Mihomo 内核（${source}）`,
          })
          const progressStream = new Transform({
            transform(chunk: Buffer, _enc, cb) {
              received += chunk.length
              const now = Date.now()
              if (now - lastEmit >= 120 || (total > 0 && received >= total)) {
                lastEmit = now
                const elapsed = Math.max(0.05, (now - startedAt) / 1000)
                const speed = Math.round(received / elapsed)
                const percent = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : undefined
                onProgress?.({
                  phase: 'downloading',
                  percent,
                  received,
                  total: total || undefined,
                  speed,
                  source,
                  message: `正在下载 Mihomo 内核（${source}）`,
                })
              }
              cb(null, chunk)
            },
          })
          await pipeline(Readable.fromWeb(resp.body as never), progressStream, createWriteStream(tmpZip))
          downloadedUrl = url
          downloadedSource = source
          downloadedBytes = received
          break
        } catch (e) {
          lastErr = `${(e as Error).message} (${url})`
          await unlink(tmpZip).catch(() => {})
        }
      }
      if (!downloadedUrl) {
        const msg = `下载 Mihomo 内核失败（已尝试更新服务器与 GitHub 官方地址）：${lastErr}`
        this.lastError = msg
        this.pushLog(msg)
        onProgress?.({ phase: 'error', message: msg })
        return { ok: false, message: msg }
      }
      if (/\.exe(\?|$)/i.test(downloadedUrl)) {
        await rename(tmpZip, targetExe)
      } else {
        onProgress?.({
          phase: 'extracting',
          percent: 100,
          received: downloadedBytes,
          total: downloadedBytes || undefined,
          source: downloadedSource,
          message: '正在解压 Mihomo 内核…',
        })
        const extractDir = join(dir, `extract-${Date.now()}`)
        await mkdir(extractDir, { recursive: true })
        try {
          await execFileAsync(
            'powershell.exe',
            [
              '-NoProfile',
              '-Command',
              `Expand-Archive -LiteralPath '${tmpZip.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
            ],
            { windowsHide: true, timeout: 60_000 },
          )
          const findExe = async (d: string): Promise<string | null> => {
            for (const entry of await readdir(d, { withFileTypes: true })) {
              const p = join(d, entry.name)
              if (entry.isDirectory()) {
                const nested = await findExe(p)
                if (nested) return nested
              } else if (/^mihomo.*\.exe$/i.test(entry.name)) {
                return p
              }
            }
            return null
          }
          const found = await findExe(extractDir)
          if (!found) {
            onProgress?.({ phase: 'error', message: '压缩包中未找到 mihomo.exe' })
            return { ok: false, message: '压缩包中未找到 mihomo.exe' }
          }
          await rename(found, targetExe)
        } finally {
          await rm(extractDir, { recursive: true, force: true }).catch(() => {})
          await unlink(tmpZip).catch(() => {})
        }
      }
      this.pushLog(`内核安装完成：${targetExe}`)
      onProgress?.({
        phase: 'done',
        percent: 100,
        received: downloadedBytes,
        total: downloadedBytes || undefined,
        source: downloadedSource,
        message: 'Mihomo 内核下载并就绪',
      })
      return { ok: true, path: targetExe, message: 'Mihomo 内核下载并就绪' }
    } catch (e) {
      await unlink(tmpZip).catch(() => {})
      const msg = `下载 Mihomo 内核失败：${(e as Error).message}`
      this.lastError = msg
      this.pushLog(msg)
      onProgress?.({ phase: 'error', message: msg })
      return { ok: false, message: msg }
    }
  }

  private currentProxyUrl(): string {
    if (!this.running) return ''
    return `http://127.0.0.1:${this.activeMixedPort}`
  }

  /** 仅单测用：注入模拟 Controller 以验证 REST 客户端与环境变量透传 */
  attachMockControllerForTest(opts: { controllerUrl: string; secret?: string; mixedPort?: number }): void {
    this.activeControllerUrl = opts.controllerUrl
    this.activeSecret = opts.secret ?? ''
    this.activeMixedPort = opts.mixedPort ?? this.cfg.mixedPort
    this.running = true
    this.applyEnvProxy()
  }

  private applyEnvProxy(): void {
    const want = this.running && this.cfg.proxyPackLeader
    if (want) {
      if (!this.envBackup) {
        this.envBackup = {
          HTTP_PROXY: process.env.HTTP_PROXY,
          HTTPS_PROXY: process.env.HTTPS_PROXY,
          ALL_PROXY: process.env.ALL_PROXY,
          NO_PROXY: process.env.NO_PROXY,
        }
      }
      const patch = buildProxyEnvPatch(this.currentProxyUrl(), this.cfg.noProxy)
      if (patch.HTTP_PROXY) process.env.HTTP_PROXY = patch.HTTP_PROXY
      if (patch.HTTPS_PROXY) process.env.HTTPS_PROXY = patch.HTTPS_PROXY
      if (patch.ALL_PROXY) process.env.ALL_PROXY = patch.ALL_PROXY
      if (patch.NO_PROXY) process.env.NO_PROXY = patch.NO_PROXY
    } else if (this.envBackup) {
      for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const) {
        const prev = this.envBackup[k]
        if (prev === undefined) delete process.env[k]
        else process.env[k] = prev
      }
      this.envBackup = null
    }
  }

  private async syncSystemProxy(): Promise<void> {
    const want = this.running && this.cfg.systemProxy
    if (want) {
      const u = this.currentProxyUrl().replace(/^https?:\/\//i, '')
      await applyWindowsSystemProxy(true, u, this.cfg.noProxy)
      this.sysProxyApplied = true
    } else if (this.sysProxyApplied) {
      await applyWindowsSystemProxy(false)
      this.sysProxyApplied = false
    }
  }

  private controllerHeaders(): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/json' }
    if (this.activeSecret) h.authorization = `Bearer ${this.activeSecret}`
    return h
  }

  private async apiFetch<T = unknown>(path: string, init?: RequestInit, timeoutMs = 8_000): Promise<T> {
    if (!this.activeControllerUrl) throw new Error('代理控制器未就绪')
    const url = `${this.activeControllerUrl.replace(/\/+$/, '')}${path}`
    const headers = { ...this.controllerHeaders(), ...(init?.headers as Record<string, string> | undefined) }
    const body = typeof init?.body === 'string' ? init.body : undefined
    // 使用 node:http 直连 127.0.0.1，彻底避免 Node --use-env-proxy 或外部 HTTP_PROXY 劫持本地控制器请求
    const resp = await localHttpRequest(url, {
      method: init?.method ?? 'GET',
      headers,
      body,
      timeoutMs,
    })
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Controller HTTP ${resp.status}${resp.body ? `: ${resp.body.slice(0, 120)}` : ''}`)
    }
    return (resp.body ? JSON.parse(resp.body) : undefined) as T
  }

  /** 启动前非提权预校验配置并预热 GeoIP/MMDB 数据库（避免首次下载阻塞提权启动导致超时或留坏文件） */
  private async precheckCoreConfig(
    coreBin: string,
    runtimePath: string,
    onProgress?: (p: ProxyCoreProgress) => void,
  ): Promise<void> {
    return new Promise((resolveCheck, rejectCheck) => {
      const child = spawn(coreBin, ['-t', '-d', this.proxyDataDir, '-f', runtimePath], {
        cwd: this.proxyDataDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const lines: string[] = []
      let notifiedGeo = false
      const onChunk = (b: Buffer) => {
        for (const raw of b.toString('utf8').split(/\r?\n/)) {
          const line = raw.trim()
          if (!line) continue
          lines.push(line)
          if (lines.length > 60) lines.shift()
          if (!notifiedGeo && /MMDB|geoip|geosite|download/i.test(line)) {
            notifiedGeo = true
            this.pushLog('正在下载或校验地理数据库（GeoIP），首次启动可能需要数十秒…')
            onProgress?.({ phase: 'downloading', message: '正在下载地理数据库（GeoIP）…' })
          }
        }
      }
      child.stdout?.on('data', onChunk)
      child.stderr?.on('data', onChunk)

      const timer = setTimeout(() => {
        killProcessTree(child)
        rejectCheck(new Error('配置校验或地理数据库（GeoIP）下载超时（60s），请检查网络连接'))
      }, 60_000)

      child.once('error', (err) => {
        clearTimeout(timer)
        rejectCheck(new Error(`无法启动 Mihomo 内核进行配置校验：${err.message}`))
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        if (code === 0) {
          resolveCheck()
          return
        }
        const errLines = lines.filter((l) => /level=(error|fatal)|error|failed|invalid/i.test(l))
        const detail = (errLines.length ? errLines.slice(-3) : lines.slice(-3)).join(' | ')
        if (detail) this.pushLog(detail)
        rejectCheck(new Error(`代理配置校验失败${detail ? `：${detail}` : `（exit=${code ?? 'unknown'}）`}`))
      })
    })
  }

  async start(feedUrl?: string, onProgress?: (p: ProxyCoreProgress) => void): Promise<ProxyStatusPayload> {
    if (this.running) return this.status()
    this.lastError = ''

    // 检查内置内核 → 合成 runtime.yaml → 非提权预校验/预热 GeoIP → 启动子进程 → 等待控制器就绪
    let coreBin = this.resolveCoreBinary()
    if (!coreBin) {
      const dl = await this.installCore(feedUrl, onProgress)
      if (!dl.ok || !dl.path) throw new Error(dl.message)
      coreBin = dl.path
    }
    const profile =
      this.cfg.profiles.find((p) => p.id === this.cfg.activeProfileId) ?? this.cfg.profiles[0]
    if (!profile || !existsSync(profile.file)) {
      throw new Error('尚未添加或选中有效订阅配置，请先在「订阅与规则」中导入订阅')
    }
    this.cfg.activeProfileId = profile.id

    const mixedPort = await pickFreePort(this.cfg.mixedPort || 17890)
    const ctrlPort = await pickFreePort(mixedPort + 1000)
    const dnsPort = await pickFreePort(mixedPort + 2000, true)
    const secret = randomBytes(16).toString('hex')
    const rawYaml = await readFile(profile.file, 'utf8')
    const runtimeYaml = buildRuntimeYaml(rawYaml, {
      mixedPort,
      controllerAddr: `127.0.0.1:${ctrlPort}`,
      secret,
      mode: this.cfg.mode,
      dnsPort,
      tunMode: this.cfg.tunMode,
      chainEnabled: this.cfg.chainEnabled,
      chainLandingGroup: this.cfg.chainLandingGroup,
      customRules: this.cfg.customRules,
    })
    await mkdir(this.proxyDataDir, { recursive: true })
    const runtimePath = join(this.proxyDataDir, 'runtime.yaml')
    await writeFile(runtimePath, runtimeYaml, 'utf8')

    // 若本地尚无完整 geoip.metadb，优先从软件内置资源释放，避免首次启动无代理时访问 GitHub 超时
    try {
      const geoRes = await ensureBundledGeoIp(this.proxyDataDir)
      if (geoRes.installed) {
        this.pushLog('已从软件内置资源释放地理数据库（geoip.metadb），无需联网下载')
      }
    } catch (e) {
      this.pushLog(`内置地理数据库释放失败，将回退由内核在线拉取：${(e as Error).message}`)
    }

    // 启动前先以非提权运行 mihomo -t：校验 YAML 语法并验证 geoip.metadb 可用
    await this.precheckCoreConfig(coreBin, runtimePath, onProgress)

    let isAdmin = false
    if (process.platform === 'win32' && this.cfg.tunMode) {
      try {
        await execFileAsync('net', ['session'], { windowsHide: true, timeout: 3_000 })
        isAdmin = true
      } catch {
        isAdmin = false
      }
    }

    this.activeMixedPort = mixedPort
    this.activeControllerUrl = `http://127.0.0.1:${ctrlPort}`
    this.activeSecret = secret

    const runId = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    const coreLogPath = join(this.proxyDataDir, `core-${runId}.log`)
    const coreErrPath = join(this.proxyDataDir, `core-${runId}.err.log`)
    const corePidPath = join(this.proxyDataDir, 'core.pid')
    const stopSigPath = join(this.proxyDataDir, `stop-${runId}.sig`)
    this.activeRunId = runId
    this.activeLogPath = coreLogPath
    this.activeErrPath = coreErrPath
    this.readLogOffset = 0
    this.readErrOffset = 0

    if (this.cfg.independentTray) {
      await writeFile(this.keepAliveFlagFile, '1\n', 'utf8').catch(() => {})
    } else {
      await unlink(this.keepAliveFlagFile).catch(() => {})
    }

    let useElevatedLog = false

    if (process.platform === 'win32' && this.cfg.tunMode && !isAdmin) {
      // Windows 虚拟网卡（Wintun）需要管理员权限：
      // 1) 通过提权脚本先清理残留的旧 mihomo.exe（避免端口/cache.db/Wintun 网卡与日志文件锁冲突）；
      // 2) 使用每次启动独立的日志文件捕获 stdout/stderr；
      // 3) 提权侧留驻轻量看门狗：开启独立托盘常驻（keep-alive.flag 存在）时，主界面退出或更新不会杀掉 mihomo，仅响应显式 stop 信号。
      this.pushLog('正在请求 Windows 管理员权限以开启虚拟网卡（TUN 模式）…')
      const esc = (s: string) => s.replace(/'/g, "''")
      const runnerPath = join(this.proxyDataDir, 'elevated-run.ps1')
      const runnerScript = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        `$dir = '${esc(this.proxyDataDir)}'`,
        `$cfg = '${esc(runtimePath)}'`,
        `$bin = '${esc(coreBin)}'`,
        `$log = '${esc(coreLogPath)}'`,
        `$err = '${esc(coreErrPath)}'`,
        `$pidFile = '${esc(corePidPath)}'`,
        `$stopSig = '${esc(stopSigPath)}'`,
        `$keepFlag = '${esc(this.keepAliveFlagFile)}'`,
        `$runId = '${runId}'`,
        `$hostPid = ${process.pid}`,
        "Get-CimInstance Win32_Process -Filter \"Name='mihomo.exe'\" | Where-Object { $_.CommandLine -like \"*$dir*\" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
        'Start-Sleep -Milliseconds 300',
        "Get-ChildItem -Path $dir -Filter 'core-*.log' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue",
        "Get-ChildItem -Path $dir -Filter 'stop-*.sig' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue",
        "$ErrorActionPreference = 'Stop'",
        "$argStr = '-d \"' + $dir + '\" -f \"' + $cfg + '\"'",
        '$p = Start-Process -FilePath $bin -ArgumentList $argStr -WorkingDirectory $dir -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $err -PassThru',
        'Set-Content -Path $pidFile -Value ($runId + ":" + $p.Id) -Encoding ASCII',
        'while (-not $p.HasExited) {',
        '  Start-Sleep -Milliseconds 400',
        '  $keepAlive = Test-Path -LiteralPath $keepFlag',
        '  $hostAlive = $null -ne (Get-Process -Id $hostPid -ErrorAction SilentlyContinue)',
        '  if ((Test-Path -LiteralPath $stopSig) -or ((-not $keepAlive) -and (-not $hostAlive))) {',
        '    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue',
        '    Remove-Item -LiteralPath $stopSig -Force -ErrorAction SilentlyContinue',
        '    break',
        '  }',
        '}',
      ].join('\r\n')
      await writeFile(runnerPath, `\uFEFF${runnerScript}\r\n`, 'utf8')

      const launcherArgs = `-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${runnerPath.replace(/"/g, '\\"')}"`
      const launcherPs = `Start-Process -FilePath 'powershell.exe' -ArgumentList '${esc(launcherArgs)}' -Verb RunAs -WindowStyle Hidden`
      try {
        await execFileAsync('powershell.exe', ['-NoProfile', '-Command', launcherPs], {
          windowsHide: true,
          timeout: 35_000,
        })
        this.elevatedPid = null
        this.elevatedStopFile = stopSigPath
        useElevatedLog = true
      } catch (e) {
        this.activeControllerUrl = ''
        this.activeSecret = ''
        this.elevatedStopFile = ''
        const rawMsg = String((e as { stderr?: string }).stderr || (e as Error).message || '')
        const cleanMsg = /cancel|取消/i.test(rawMsg) ? '用户取消了管理员权限授权' : rawMsg.split(/\r?\n/).find((l) => l.trim()) || rawMsg
        throw new Error(`虚拟网卡需要管理员权限，UAC 授权已取消或失败：${cleanMsg}`)
      }
    } else {
      // 普通模式同样将 stdout/stderr 重定向到独立文件并以 detached 启动，确保主进程退出或更新时不因管道关闭而终止 mihomo
      const outFd = openSync(coreLogPath, 'a')
      const errFd = openSync(coreErrPath, 'a')
      let child: ChildProcess
      try {
        child = spawn(coreBin, ['-d', this.proxyDataDir, '-f', runtimePath], {
          cwd: this.proxyDataDir,
          detached: true,
          windowsHide: true,
          stdio: ['ignore', outFd, errFd],
        })
      } finally {
        try { closeSync(outFd) } catch { /* ignore */ }
        try { closeSync(errFd) } catch { /* ignore */ }
      }
      this.child = child
      this.elevatedPid = child.pid ?? null
      if (this.cfg.independentTray) {
        child.unref()
      }
      useElevatedLog = true
      child.once('exit', (code) => {
        if (this.child === child) {
          this.child = null
          const wasRunning = this.running
          this.running = false
          this.applyEnvProxy()
          void this.syncSystemProxy()
          void unlink(this.daemonSessionFile).catch(() => {})
          if (wasRunning && code && code !== 0) {
            this.lastError = `代理内核异常退出（exit=${code}）`
            this.pushLog(this.lastError)
          }
        }
      })
    }

    // 轮询等待 Controller 就绪（提权模式 20 秒，普通模式 15 秒；同步增量读取日志文件并检测进程早退）
    const deadline = Date.now() + (this.cfg.tunMode ? 20_000 : 15_000)
    let ready = false
    const syncElevatedState = async (): Promise<boolean> => {
      if (!useElevatedLog) return false
      if (!this.elevatedPid && existsSync(corePidPath)) {
        const pidText = await readFile(corePidPath, 'utf8').catch(() => '')
        const prefix = `${runId}:`
        if (pidText.trim().startsWith(prefix)) {
          const pid = Number(pidText.trim().slice(prefix.length))
          if (Number.isInteger(pid) && pid > 0) this.elevatedPid = pid
        }
      }
      return this.pullFileLogsIncremental()
    }

    while (Date.now() < deadline) {
      if (this.child && this.child.exitCode !== null) break
      const sawFatal = await syncElevatedState()
      if (sawFatal) break
      if (useElevatedLog && this.elevatedPid && !isPidAlive(this.elevatedPid)) {
        await syncElevatedState()
        break
      }
      try {
        await this.apiFetch('/version', undefined, 800)
        ready = true
        break
      } catch {
        await new Promise((r) => setTimeout(r, 250))
      }
    }
    if (!ready) {
      await syncElevatedState()
      const errLogs = this.logs.filter((l) => /level=(error|fatal)|error|failed|denied|conflict/i.test(l))
      const tail = (errLogs.length ? errLogs.slice(-3) : this.logs.slice(-4)).join(' | ')
      await this.stop()
      throw new Error(`Mihomo 内核启动超时或配置校验失败${tail ? `：${tail}` : ''}`)
    }

    this.running = true
    this.applyEnvProxy()
    await this.syncSystemProxy()
    this.pushLog(
      `代理已启动（端口 127.0.0.1:${mixedPort}，模式 ${this.cfg.mode}${this.cfg.tunMode ? '，虚拟网卡 TUN 已开启' : ''}）`,
    )

    // 恢复上次记住的策略组节点选择
    if (profile.selectedMap) {
      for (const [group, node] of Object.entries(profile.selectedMap)) {
        await this.apiFetch(`/proxies/${encodeURIComponent(group)}`, {
          method: 'PUT',
          body: JSON.stringify({ name: node }),
        }).catch(() => undefined)
      }
    }

    await this.save()
    await this.writeDaemonSession()
    await this.syncKeepAliveState()
    return this.status()
  }

  /** Host 退出或版本更新重启时的收尾：开启独立托盘常驻时保持 Mihomo 与系统代理继续运行，否则彻底停止 */
  async shutdownOnHostExit(): Promise<void> {
    if (this.running && this.cfg.independentTray) {
      await this.syncKeepAliveState().catch(() => {})
      if (this.child) {
        try {
          this.child.unref()
        } catch {
          /* ignore */
        }
        this.child = null
      }
      return
    }
    await this.stop()
  }

  async stop(): Promise<ProxyStatusPayload> {
    const hadTun = this.running && this.cfg.tunMode && Boolean(this.activeControllerUrl)
    if (hadTun) {
      // 优先通过 127.0.0.1 Controller API 立刻关闭虚拟网卡，确保无需二次 UAC 即可瞬间释放 Wintun 与路由
      await this.apiFetch('/configs', { method: 'PATCH', body: JSON.stringify({ tun: { enable: false } }) }, 2_000).catch(
        () => {},
      )
    }
    this.running = false
    this.applyEnvProxy()
    await this.syncSystemProxy()
    await unlink(this.keepAliveFlagFile).catch(() => {})
    await unlink(this.daemonSessionFile).catch(() => {})
    if (this.child) {
      const c = this.child
      this.child = null
      killProcessTree(c)
    }
    const stopSig = this.elevatedStopFile
    this.elevatedStopFile = ''
    const pid = this.elevatedPid
    this.elevatedPid = null
    if (stopSig) {
      // 通知提权看门狗立刻终止管理员权限的 mihomo.exe（无需二次 UAC）
      await writeFile(stopSig, 'stop\n', 'utf8').catch(() => {})
      if (pid) {
        const waitUntil = Date.now() + 1_500
        while (Date.now() < waitUntil && isPidAlive(pid)) {
          await new Promise((r) => setTimeout(r, 150))
        }
      }
    }
    if (pid && isPidAlive(pid)) {
      try {
        process.kill(pid)
      } catch {
        /* 兜底忽略 */
      }
    }
    this.activeControllerUrl = ''
    this.activeSecret = ''
    this.activeLogPath = ''
    this.activeErrPath = ''
    this.pushLog('代理已停止')
    return this.status()
  }

  async updateSettings(patch: {
    mode?: ProxyMode
    mixedPort?: number
    corePath?: string
    tunMode?: boolean
    chainEnabled?: boolean
    chainLandingGroup?: string
    proxyPackLeader?: boolean
    systemProxy?: boolean
    independentTray?: boolean
    noProxy?: string
    customRules?: string[]
  }): Promise<ProxyStatusPayload> {
    let needRestart = false
    if (patch.mode === 'rule' || patch.mode === 'global' || patch.mode === 'direct') {
      this.cfg.mode = patch.mode
      if (this.running) {
        await this.apiFetch('/configs', { method: 'PATCH', body: JSON.stringify({ mode: patch.mode }) }).catch(() => {})
      }
    }
    if (typeof patch.mixedPort === 'number' && patch.mixedPort > 1024 && patch.mixedPort < 65535) {
      if (this.cfg.mixedPort !== patch.mixedPort) needRestart = this.running
      this.cfg.mixedPort = Math.round(patch.mixedPort)
    }
    if (typeof patch.corePath === 'string') {
      const p = patch.corePath.trim()
      if (p) this.cfg.corePath = p
      else delete this.cfg.corePath
    }
    if (typeof patch.tunMode === 'boolean' && this.cfg.tunMode !== patch.tunMode) {
      this.cfg.tunMode = patch.tunMode
      if (this.running) needRestart = true
    }
    if (typeof patch.chainEnabled === 'boolean' && this.cfg.chainEnabled !== patch.chainEnabled) {
      this.cfg.chainEnabled = patch.chainEnabled
      if (this.running) needRestart = true
    }
    if (typeof patch.chainLandingGroup === 'string' && patch.chainLandingGroup.trim()) {
      const nextGrp = patch.chainLandingGroup.trim()
      if (this.cfg.chainLandingGroup !== nextGrp) {
        this.cfg.chainLandingGroup = nextGrp
        if (this.running && this.cfg.chainEnabled) needRestart = true
      }
    }
    if (typeof patch.proxyPackLeader === 'boolean') this.cfg.proxyPackLeader = patch.proxyPackLeader
    if (typeof patch.systemProxy === 'boolean') this.cfg.systemProxy = patch.systemProxy
    if (typeof patch.independentTray === 'boolean') this.cfg.independentTray = patch.independentTray
    if (typeof patch.noProxy === 'string') this.cfg.noProxy = patch.noProxy.trim() || DEFAULT_NO_PROXY
    if (Array.isArray(patch.customRules)) {
      this.cfg.customRules = patch.customRules.map((r) => String(r).trim()).filter(Boolean)
      if (this.running) needRestart = true
    }

    await this.save()
    if (needRestart) {
      await this.stop()
      await this.start()
    } else {
      this.applyEnvProxy()
      await this.syncSystemProxy()
      await this.syncKeepAliveState()
      if (this.child && this.cfg.independentTray) {
        try { this.child.unref() } catch { /* ignore */ }
      }
    }
    return this.status()
  }

  async addProfileFromUrl(name: string, url: string): Promise<ProxyProfile> {
    const cleanUrl = url.trim()
    if (!/^https?:\/\//i.test(cleanUrl)) throw new Error('订阅链接必须以 http:// 或 https:// 开头')
    registerSecret(cleanUrl)
    const resp = await fetch(cleanUrl, {
      headers: { 'user-agent': 'clash-verge/v2.0.0 mihomo' },
      signal: AbortSignal.timeout(25_000),
    })
    if (!resp.ok) throw new Error(`拉取订阅失败（HTTP ${resp.status}）`)
    const text = await resp.text()
    if (!text.trim() || (!text.includes('proxies') && !text.includes('proxy-groups') && !text.includes('proxy-providers'))) {
      throw new Error('订阅内容不是有效的 Clash/Mihomo YAML 配置（未检测到 proxies 字段）')
    }
    const info = parseSubscriptionUserinfo(resp.headers.get('subscription-userinfo'))
    const id = `pf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    await mkdir(this.profilesDir, { recursive: true })
    const file = join(this.profilesDir, `${id}.yaml`)
    await writeFile(file, text, 'utf8')
    const profile: ProxyProfile = {
      id,
      name: name.trim() || new URL(cleanUrl).hostname,
      type: 'url',
      url: cleanUrl,
      file,
      updatedAt: Date.now(),
      ...(info ? { info } : {}),
    }
    this.cfg.profiles.push(profile)
    if (!this.cfg.activeProfileId) this.cfg.activeProfileId = id
    await this.save()
    return profile
  }

  async addProfileFromContent(name: string, yamlContent: string): Promise<ProxyProfile> {
    if (!yamlContent.trim()) throw new Error('YAML 配置内容不能为空')
    const id = `pf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    await mkdir(this.profilesDir, { recursive: true })
    const file = join(this.profilesDir, `${id}.yaml`)
    await writeFile(file, yamlContent, 'utf8')
    const profile: ProxyProfile = {
      id,
      name: name.trim() || '本地配置',
      type: 'file',
      file,
      updatedAt: Date.now(),
    }
    this.cfg.profiles.push(profile)
    if (!this.cfg.activeProfileId) this.cfg.activeProfileId = id
    await this.save()
    return profile
  }

  async updateProfile(id: string): Promise<ProxyProfile> {
    const p = this.cfg.profiles.find((x) => x.id === id)
    if (!p) throw new Error('未找到指定订阅')
    if (p.type !== 'url' || !p.url) throw new Error('本地导入的配置不支持远程更新')
    const resp = await fetch(p.url, {
      headers: { 'user-agent': 'clash-verge/v2.0.0 mihomo' },
      signal: AbortSignal.timeout(25_000),
    })
    if (!resp.ok) throw new Error(`更新订阅失败（HTTP ${resp.status}）`)
    const text = await resp.text()
    await writeFile(p.file, text, 'utf8')
    p.updatedAt = Date.now()
    const info = parseSubscriptionUserinfo(resp.headers.get('subscription-userinfo'))
    if (info) p.info = info
    await this.save()
    if (this.running && this.cfg.activeProfileId === id) {
      await this.stop()
      await this.start()
    }
    return p
  }

  async selectProfile(id: string): Promise<ProxyStatusPayload> {
    if (!this.cfg.profiles.some((p) => p.id === id)) throw new Error('未找到指定订阅')
    this.cfg.activeProfileId = id
    await this.save()
    if (this.running) {
      await this.stop()
      await this.start()
    }
    return this.status()
  }

  async removeProfile(id: string): Promise<ProxyStatusPayload> {
    const idx = this.cfg.profiles.findIndex((p) => p.id === id)
    if (idx < 0) return this.status()
    const [removed] = this.cfg.profiles.splice(idx, 1)
    if (removed?.file) await unlink(removed.file).catch(() => {})
    if (this.cfg.activeProfileId === id) {
      this.cfg.activeProfileId = this.cfg.profiles[0]?.id
    }
    await this.save()
    return this.status()
  }

  async getProxyGroups(): Promise<ProxyGroupInfo[]> {
    if (!this.running) return []
    const data = await this.apiFetch<{ proxies?: Record<string, Record<string, unknown>> }>('/proxies')
    const all = data?.proxies ?? {}
    const groups: ProxyGroupInfo[] = []
    for (const [name, item] of Object.entries(all)) {
      if (!Array.isArray(item.all) || !item.all.length) continue
      const type = String(item.type ?? '')
      if (name === 'GLOBAL' && this.cfg.mode !== 'global') continue
      const nodes: ProxyNodeInfo[] = (item.all as unknown[]).map((n) => {
        const nodeName = String(n)
        const target = all[nodeName]
        const hist = Array.isArray(target?.history) ? (target.history as Array<{ delay?: number }>) : []
        const lastDelay = hist.length ? Number(hist[hist.length - 1]?.delay ?? 0) : undefined
        return {
          name: nodeName,
          type: String(target?.type ?? ''),
          ...(lastDelay !== undefined && lastDelay > 0 ? { delay: lastDelay } : {}),
        }
      })
      groups.push({ name, type, now: String(item.now ?? ''), all: nodes })
    }
    const priority = (name: string): number => {
      if (name === CHAIN_DIALER_GROUP_NAME) return 0
      if (name === CHAIN_LANDING_GROUP_NAME) return 1
      return 2
    }
    groups.sort((a, b) => priority(a.name) - priority(b.name))
    return groups
  }

  async selectProxyNode(group: string, node: string): Promise<void> {
    await this.apiFetch(`/proxies/${encodeURIComponent(group)}`, {
      method: 'PUT',
      body: JSON.stringify({ name: node }),
    })
    const active = this.cfg.profiles.find((p) => p.id === this.cfg.activeProfileId)
    if (active) {
      active.selectedMap = { ...(active.selectedMap ?? {}), [group]: node }
      await this.save()
    }
  }

  async testGroupDelay(
    group: string,
    testUrl = 'https://www.gstatic.com/generate_204',
    timeoutMs = 5_000,
  ): Promise<Record<string, number>> {
    if (!this.running) return {}
    try {
      const res = await this.apiFetch<Record<string, number>>(
        `/group/${encodeURIComponent(group)}/delay?url=${encodeURIComponent(testUrl)}&timeout=${timeoutMs}`,
        undefined,
        timeoutMs + 3_000,
      )
      if (res && typeof res === 'object') return res
    } catch {
      /* 回退逐节点并发测速（兼容旧版控制器） */
    }
    const groups = await this.getProxyGroups()
    const target = groups.find((g) => g.name === group)
    if (!target) return {}
    const out: Record<string, number> = {}
    await Promise.all(
      target.all.slice(0, 40).map(async (n) => {
        try {
          const r = await this.apiFetch<{ delay?: number }>(
            `/proxies/${encodeURIComponent(n.name)}/delay?url=${encodeURIComponent(testUrl)}&timeout=${timeoutMs}`,
            undefined,
            timeoutMs + 2_000,
          )
          if (typeof r?.delay === 'number' && r.delay > 0) out[n.name] = r.delay
        } catch {
          out[n.name] = 0
        }
      }),
    )
    return out
  }

  async getConnections(): Promise<{ uploadTotal: number; downloadTotal: number; connections: ProxyConnectionItem[] }> {
    if (!this.running) return { uploadTotal: 0, downloadTotal: 0, connections: [] }
    const data = await this.apiFetch<{
      uploadTotal?: number
      downloadTotal?: number
      connections?: Array<Record<string, unknown>>
    }>('/connections')
    const list: ProxyConnectionItem[] = (data?.connections ?? []).slice(0, 80).map((c) => {
      const meta = (c.metadata && typeof c.metadata === 'object' ? c.metadata : {}) as Record<string, unknown>
      const host = String(meta.host || meta.destinationIP || '')
      const port = meta.destinationPort ? `:${String(meta.destinationPort)}` : ''
      return {
        id: String(c.id ?? ''),
        host: `${host}${port}`,
        network: String(meta.network ?? ''),
        rule: [String(c.rule ?? ''), String(c.rulePayload ?? '')].filter(Boolean).join(': '),
        chains: Array.isArray(c.chains) ? (c.chains as unknown[]).map(String) : [],
        upload: Number(c.upload ?? 0),
        download: Number(c.download ?? 0),
        start: String(c.start ?? ''),
      }
    })
    return {
      uploadTotal: Number(data?.uploadTotal ?? 0),
      downloadTotal: Number(data?.downloadTotal ?? 0),
      connections: list,
    }
  }

  async closeConnections(id?: string): Promise<void> {
    if (!this.running) return
    const path = id ? `/connections/${encodeURIComponent(id)}` : '/connections'
    await this.apiFetch(path, { method: 'DELETE' }).catch(() => {})
  }

  async sampleTraffic(): Promise<{ up: number; down: number } | undefined> {
    if (!this.running || !this.activeControllerUrl) return undefined
    return new Promise((resolveSample) => {
      let settled = false
      const done = (v?: { up: number; down: number }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveSample(v)
      }
      const u = new URL(`${this.activeControllerUrl.replace(/\/+$/, '')}/traffic`)
      const req = httpRequest(
        {
          hostname: u.hostname,
          port: u.port ? Number(u.port) : 80,
          path: `${u.pathname}${u.search}`,
          method: 'GET',
          headers: this.controllerHeaders(),
        },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            res.destroy()
            done(undefined)
            return
          }
          let buf = ''
          res.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8')
            const line = buf.split(/\r?\n/).find((l) => l.trim().startsWith('{'))
            if (line) {
              try {
                const parsed = JSON.parse(line) as { up?: number; down?: number }
                res.destroy()
                done({ up: Number(parsed.up ?? 0), down: Number(parsed.down ?? 0) })
              } catch {
                /* 等待完整一行 */
              }
            }
          })
          res.on('end', () => done(undefined))
          res.on('error', () => done(undefined))
        },
      )
      const timer = setTimeout(() => {
        req.destroy()
        done(undefined)
      }, 1_500)
      req.on('error', () => done(undefined))
      req.end()
    })
  }

  async status(withTraffic = false): Promise<ProxyStatusPayload> {
    if (this.running) {
      await this.pullFileLogsIncremental()
      // 若外部通过独立托盘图标直接停止了代理，这里探测并同步回未运行态
      if (!existsSync(this.daemonSessionFile) && !this.child && this.activeRunId) {
        try {
          await this.apiFetch('/version', undefined, 600)
        } catch {
          this.running = false
          this.activeControllerUrl = ''
          this.activeSecret = ''
          this.applyEnvProxy()
        }
      } else if (existsSync(this.stateFile)) {
        // 同步独立托盘右键切换的最新路由模式
        try {
          const disk = JSON.parse(await readFile(this.stateFile, 'utf8')) as Partial<ProxyConfig>
          if (disk.mode === 'rule' || disk.mode === 'global' || disk.mode === 'direct') {
            this.cfg.mode = disk.mode
          }
        } catch {
          /* ignore */
        }
      }
    }
    const corePath = this.resolveCoreBinary()
    let traffic: { up: number; down: number } | undefined
    let trafficTotals: { up: number; down: number } | undefined
    if (withTraffic && this.running) {
      const [tr, connData, verData] = await Promise.all([
        this.sampleTraffic().catch(() => undefined),
        this.apiFetch<{ uploadTotal?: number; downloadTotal?: number }>('/connections', undefined, 1500).catch(() => null),
        !this.coreVersion
          ? this.apiFetch<{ version?: string }>('/version', undefined, 1000).catch(() => null)
          : Promise.resolve(null),
      ])
      traffic = tr
      if (connData) {
        trafficTotals = {
          up: Number(connData.uploadTotal ?? 0),
          down: Number(connData.downloadTotal ?? 0),
        }
      }
      if (verData?.version) {
        this.coreVersion = String(verData.version).trim()
      }
    }
    return {
      running: this.running,
      mode: this.cfg.mode,
      coreInstalled: Boolean(corePath),
      corePath,
      ...(this.coreVersion ? { coreVersion: this.coreVersion } : {}),
      mixedPort: this.running ? this.activeMixedPort : this.cfg.mixedPort,
      controllerUrl: this.activeControllerUrl,
      proxyUrl: this.currentProxyUrl(),
      tunMode: this.cfg.tunMode,
      chainEnabled: this.cfg.chainEnabled,
      chainLandingGroup: this.cfg.chainLandingGroup,
      proxyPackLeader: this.cfg.proxyPackLeader,
      systemProxy: this.cfg.systemProxy,
      independentTray: this.cfg.independentTray,
      noProxy: this.cfg.noProxy,
      customRules: [...this.cfg.customRules],
      activeProfileId: this.cfg.activeProfileId ?? '',
      profiles: this.cfg.profiles.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        file: p.file,
        updatedAt: p.updatedAt,
        ...(p.info ? { info: p.info } : {}),
        ...(p.selectedMap ? { selectedMap: p.selectedMap } : {}),
        hasUrl: Boolean(p.url),
        ...(p.url ? { urlMasked: maskSubscriptionUrl(p.url) } : {}),
      })),
      ...(traffic ? { traffic } : {}),
      ...(trafficTotals ? { trafficTotals } : {}),
      logs: this.logs.slice(-60),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    }
  }
}
