/**
 * 策略：路径边界（含 realpath 符号链接防逃逸）+ 三档模式 + 危险命令清单 + 持久化细粒度权限规则。
 *
 * 优先级（高 → 低）：
 *   1. deny 规则（可拦截 read/write/shell，如保护 .env 与私钥）
 *   2. read-only 档拦截一切写操作
 *   3. 非 full 档拦截工作区越界写（含 symlink / junction 真实路径检查）
 *   4. 危险命令清单命中（full 档亦强制 ask）
 *   5. ask 规则
 *   6. allow 规则
 *   7. 默认三档模式（read=allow, full=allow, guarded=ask）
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Mode, Permission } from './types.ts'

export type Gate = 'allow' | 'ask' | 'deny'

/** 命中的危险操作（进审批卡，让用户一眼看懂风险） */
export interface DangerHit {
  why: string
  match: string
}

// 持久化细粒度权限规则（语法：tool(pattern) 或 tool，如 "shell(git status*)" / "read(**/.env*)"）
export interface PermissionRules {
  allow?: string[]
  ask?: string[]
  deny?: string[]
}

/**
 * 危险命令清单：命中就一律问一次（full 档也不自动放行）。
 */
const DANGERS: Array<{ re: RegExp; why: string }> = [
  // rm 的递归 + 强制：-rf 写在一起，或拆成 -r -f / --recursive --force 都要认
  {
    re: /\brm\b(?=[^\n;|&]*(?:\s-[a-zA-Z]*r[a-zA-Z]*\b|\s--recursive\b))(?=[^\n;|&]*(?:\s-[a-zA-Z]*f[a-zA-Z]*\b|\s--force\b))[^\n;|&]*/i,
    why: '递归强制删除（rm -rf）',
  },
  { re: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*\s+)+(?:\/|~|\*|\.\.?)/, why: '递归删除关键路径' },
  // Windows：PowerShell 的 Remove-Item / ri 递归删除，或强制删除通配/关键路径；CMD 的 rd/rmdir /s、del/erase /f /s /q
  { re: /\b(?:Remove-Item|ri)\b[^\n;|&]*(?:-Recurse\b|-r\b)/i, why: '递归删除文件/目录（Remove-Item -Recurse）' },
  { re: /\b(?:Remove-Item|ri)\b(?=[^\n;|&]*(?:-Force\b|-fo\b))[^\n;|&]*(?:[\\/]\*|\s\*|\.\.?[\\/]|[A-Za-z]:\\Windows\b)/i, why: '强制删除关键/通配路径（Remove-Item -Force）' },
  { re: /\b(?:rd|rmdir)\b[^\n;|&]*\s\/s\b/i, why: '递归删除目录（rd /s）' },
  { re: /\b(?:del|erase)\b[^\n;|&]*\s\/[fsq]\b/i, why: '强制/递归删除文件（del /f /s）' },
  // PowerShell 编码执行与动态脚本执行（常见绕过手法）
  { re: /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n;|&]*\s-(?:e|enc|encodedcommand)\b/i, why: 'PowerShell 编码命令执行（EncodedCommand）' },
  { re: /\b(?:iex|Invoke-Expression)\b/i, why: '动态脚本执行（Invoke-Expression）' },
  // 系统关键目录破坏
  { re: /\b(?:C:\\Windows\\System32|\/etc\/passwd|\/etc\/shadow)\b/i, why: '触及系统关键路径' },
  { re: /\bgit\s+(?:reset\s+--hard|push\s+(?:-f|--force)\b|clean\s+-[a-zA-Z]*[fd])/, why: '不可逆的 git 操作（丢本地改动或覆写远端）' },
  { re: /\b(?:DROP|TRUNCATE)\s+(?:TABLE|DATABASE|SCHEMA)\b/i, why: '删表 / 删库' },
  { re: /\bDELETE\s+FROM\b(?![^;]*\bWHERE\b)/i, why: '无条件 DELETE（没有 WHERE）' },
  { re: /\b(?:mkfs|diskpart|bcdedit|format\s+[a-zA-Z]:)/i, why: '改磁盘 / 引导' },
  { re: /\bdd\s+if=/i, why: 'dd 写裸设备' },
  { re: /\b(?:curl|wget|iwr|Invoke-WebRequest)\b[^\n|]*\|\s*(?:sh|bash|zsh|iex|powershell)\b/i, why: '下载内容直接执行' },
  { re: /\b(?:shutdown|Stop-Computer|Restart-Computer)\b/i, why: '关机 / 重启' },
  { re: /\btaskkill\b[^\n]*\/f\b/i, why: '强杀进程' },
  { re: /\b(?:chmod\s+-R\s+777|icacls\b[^\n]*\/grant\b)/i, why: '放宽权限' },
]

/** 文本里是否命中危险操作；没命中返回 null */
export function dangerOf(text: string): DangerHit | null {
  if (!text) return null
  for (const d of DANGERS) {
    const m = d.re.exec(text)
    if (m) return { why: d.why, match: m[0].slice(0, 80) }
  }
  return null
}

/** 解析真实路径：目标不存在时逐级向上找最近存在的父目录做 realpath，防止 symlink / junction 逃逸 */
function resolveRealPath(abs: string): string {
  const normalized = resolve(abs)
  try {
    return realpathSync(normalized)
  } catch {
    const tail: string[] = []
    let cur = normalized
    for (let i = 0; i < 64; i++) {
      const parent = dirname(cur)
      if (parent === cur) break
      tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ''))
      cur = parent
      try {
        const realParent = realpathSync(cur)
        return join(realParent, ...tail)
      } catch {
        /* 继续向上找 */
      }
    }
    return normalized
  }
}

function insideLogical(root: string, abs: string): boolean {
  const rel = relative(root, abs)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/')
  let re = '^'
  for (let i = 0; i < norm.length; i++) {
    const c = norm[i]!
    if (c === '*' && norm[i + 1] === '*') {
      re += '.*'
      i++
      if (norm[i + 1] === '/') i++
    } else if (c === '*') {
      re += '.*'
    } else if (c === '?') {
      re += '.'
    } else if (/[.+^${}()|[\]\\]/.test(c)) {
      re += `\\${c}`
    } else {
      re += c
    }
  }
  re += '$'
  return new RegExp(re, process.platform === 'win32' ? 'i' : '')
}

function matchPermissionExpr(expr: string, toolName: string, subjects: string[]): boolean {
  const clean = expr.trim()
  if (!clean) return false
  const m = /^([a-zA-Z0-9_*-]+)(?:\((.*)\))?$/.exec(clean)
  if (!m) return false
  const toolPat = m[1]!
  const argPat = m[2]?.trim()
  const toolMatch = toolPat === '*' || toolPat.toLowerCase() === toolName.toLowerCase()
  if (!toolMatch) return false
  if (!argPat || argPat === '*') return true
  const re = globToRegExp(argPat)
  return subjects.some((s) => re.test(s.replace(/\\/g, '/')))
}

/** 清洗权限规则配置 */
export function cleanPermissionRules(raw: unknown): PermissionRules | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const pick = (k: 'allow' | 'ask' | 'deny'): string[] | undefined => {
    if (!Array.isArray(obj[k])) return undefined
    const list = (obj[k] as unknown[])
      .map((x) => (typeof x === 'string' ? x.trim() : ''))
      .filter(Boolean)
      .slice(0, 100)
    return list.length ? list : undefined
  }
  const allow = pick('allow')
  const ask = pick('ask')
  const deny = pick('deny')
  if (!allow && !ask && !deny) return undefined
  return { ...(allow ? { allow } : {}), ...(ask ? { ask } : {}), ...(deny ? { deny } : {}) }
}

/** 合并全局与项目级权限规则（deny / ask / allow 并集） */
export function mergePermissionRules(
  globalRules?: PermissionRules,
  projectRules?: PermissionRules,
): PermissionRules | undefined {
  const merge = (a?: string[], b?: string[]): string[] | undefined => {
    const out = [...(a ?? []), ...(b ?? [])].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i)
    return out.length ? out : undefined
  }
  const allow = merge(globalRules?.allow, projectRules?.allow)
  const ask = merge(globalRules?.ask, projectRules?.ask)
  const deny = merge(globalRules?.deny, projectRules?.deny)
  if (!allow && !ask && !deny) return undefined
  return { ...(allow ? { allow } : {}), ...(ask ? { ask } : {}), ...(deny ? { deny } : {}) }
}

/** 读取项目级 <root>/.packleader/permissions.json */
export function loadProjectPermissionRules(root: string): PermissionRules | undefined {
  const file = join(resolve(root), '.packleader', 'permissions.json')
  if (!existsSync(file)) return undefined
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    return cleanPermissionRules(raw)
  } catch {
    return undefined
  }
}

export class Policy {
  /** 可运行期切换（GUI 里换 workspace / 改权限档位） */
  root: string
  mode: Mode
  rules?: PermissionRules

  constructor(root: string, mode: Mode, rules?: PermissionRules) {
    this.root = resolve(root)
    this.mode = mode
    this.rules = rules
  }

  setMode(mode: Mode): void {
    this.mode = mode
  }

  setRoot(root: string): void {
    this.root = resolve(root)
  }

  setRules(rules: PermissionRules | undefined): void {
    this.rules = rules
  }

  /** 相对路径按 workspace root 解析 */
  absolute(p: string): string {
    return isAbsolute(p) ? resolve(p) : resolve(this.root, p)
  }

  /** 是否在 workspace 内（含逻辑路径与 realpath 符号链接防逃逸双重校验） */
  inside(abs: string): boolean {
    if (!insideLogical(this.root, abs)) return false
    const realRoot = resolveRealPath(this.root)
    const realAbs = resolveRealPath(abs)
    return insideLogical(realRoot, realAbs)
  }

  /**
   * 越界的第一个路径；都在域内则返回 undefined。
   */
  outsideOf(paths: string | string[] | undefined): string | undefined {
    const list = paths === undefined ? [] : typeof paths === 'string' ? [paths] : paths
    return list.find((p) => typeof p === 'string' && p !== '' && !this.inside(p))
  }

  private ruleDecision(toolName: string, absPath?: string | string[], detail?: string): Gate | null {
    if (!this.rules) return null
    const paths = absPath === undefined ? [] : typeof absPath === 'string' ? [absPath] : absPath
    const subjects: string[] = []
    if (detail) subjects.push(detail.trim())
    for (const p of paths) {
      if (!p) continue
      subjects.push(p)
      const rel = relative(this.root, p)
      if (rel && !rel.startsWith('..')) subjects.push(rel)
    }
    if (this.rules.deny?.some((e) => matchPermissionExpr(e, toolName, subjects))) return 'deny'
    if (this.rules.ask?.some((e) => matchPermissionExpr(e, toolName, subjects))) return 'ask'
    if (this.rules.allow?.some((e) => matchPermissionExpr(e, toolName, subjects))) return 'allow'
    return null
  }

  /**
   * 工具是否放行：
   *  - 命中 deny 规则 → 一律 deny（甚至可阻止 read 读取 .env/私钥）
   *  - read → allow
   *  - write → read-only 档一律 deny；任一 target 出界即 deny（full 档除外）；命中危险清单 → ask；
   *            其次按 ask/allow 规则；最后 full=allow / guarded=ask
   */
  gate(permission: Permission, absPath?: string | string[], detail?: string, toolName?: string): Gate {
    const ruleHit = toolName ? this.ruleDecision(toolName, absPath, detail) : null
    if (ruleHit === 'deny') return 'deny'
    if (permission === 'read') return ruleHit === 'ask' ? 'ask' : 'allow'
    if (this.mode === 'read-only' || this.mode === 'plan') return 'deny'
    if (this.mode !== 'full' && this.outsideOf(absPath)) return 'deny'
    if (detail && dangerOf(detail)) return 'ask'
    if (ruleHit === 'ask') return 'ask'
    if (ruleHit === 'allow') return 'allow'
    if (this.mode === 'full') return 'allow'
    return 'ask'
  }

  describe(): string {
    return `${this.mode} @ ${this.root}`
  }
}
