/**
 * 声明式生命周期 Hooks 引擎：
 *   - 支持事件：PreToolUse（可拦截）/ PostToolUse / TurnEnd
 *   - 配置来源：`<dataDir>/hooks.json` 与 `<root>/.packleader/hooks.json`
 *   - 支持动作：本机 shell 命令（PL_HOOK_PAYLOAD 环境变量传 JSON）或 HTTP Webhook 通知
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runShell } from '../tools/shell.ts'

export type HookEventName = 'PreToolUse' | 'PostToolUse' | 'TurnEnd'

export interface HookRule {
  /** 可选工具名匹配（支持精确名或 * 通配，仅 PreToolUse/PostToolUse 生效） */
  tool?: string
  /** 本机命令（通过 PL_HOOK_PAYLOAD 环境变量读取 JSON 上下文） */
  command?: string
  /** 远程 Webhook URL（POST JSON 通知） */
  webhook?: string
  /** 单条钩子超时（毫秒），默认 15000 */
  timeoutMs?: number
}

export type HooksConfig = Partial<Record<HookEventName, HookRule[]>>

export interface HookRunResult {
  blocked: boolean
  reason?: string
  messages: string[]
}

function cleanHookRules(raw: unknown): HookRule[] {
  if (!Array.isArray(raw)) return []
  const out: HookRule[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const command = typeof o.command === 'string' && o.command.trim() ? o.command.trim() : undefined
    const webhook = typeof o.webhook === 'string' && /^https?:\/\//i.test(o.webhook.trim()) ? o.webhook.trim() : undefined
    if (!command && !webhook) continue
    const tool = typeof o.tool === 'string' && o.tool.trim() ? o.tool.trim() : undefined
    const timeoutMs = typeof o.timeoutMs === 'number' && Number.isFinite(o.timeoutMs)
      ? Math.max(1000, Math.min(60_000, Math.round(o.timeoutMs)))
      : undefined
    out.push({ ...(tool ? { tool } : {}), ...(command ? { command } : {}), ...(webhook ? { webhook } : {}), ...(timeoutMs ? { timeoutMs } : {}) })
  }
  return out
}

function readHooksFile(file: string): HooksConfig {
  if (!existsSync(file)) return {}
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>
    const out: HooksConfig = {}
    for (const ev of ['PreToolUse', 'PostToolUse', 'TurnEnd'] as const) {
      const rules = cleanHookRules(raw[ev])
      if (rules.length) out[ev] = rules
    }
    return out
  } catch {
    return {}
  }
}

/** 合并全局与项目级 hooks.json 配置 */
export function loadHooksConfig(opts: { root?: string; dataDir?: string }): HooksConfig {
  const globalCfg = opts.dataDir ? readHooksFile(join(resolve(opts.dataDir), 'hooks.json')) : {}
  const projCfg = opts.root ? readHooksFile(join(resolve(opts.root), '.packleader', 'hooks.json')) : {}
  const merged: HooksConfig = {}
  for (const ev of ['PreToolUse', 'PostToolUse', 'TurnEnd'] as const) {
    const list = [...(globalCfg[ev] ?? []), ...(projCfg[ev] ?? [])]
    if (list.length) merged[ev] = list
  }
  return merged
}

function matchToolPattern(pattern: string | undefined, toolName: string | undefined): boolean {
  if (!pattern || pattern === '*') return true
  if (!toolName) return false
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`, 'i').test(toolName)
}

export class HookRunner {
  private readonly cfg: HooksConfig
  private readonly cwd: string

  constructor(cfg: HooksConfig, cwd: string) {
    this.cfg = cfg
    this.cwd = resolve(cwd)
  }

  hasHooks(event: HookEventName): boolean {
    return Boolean(this.cfg[event]?.length)
  }

  async run(
    event: HookEventName,
    payload: Record<string, unknown>,
    opts?: { toolName?: string; signal?: AbortSignal },
  ): Promise<HookRunResult> {
    const rules = (this.cfg[event] ?? []).filter((r) => matchToolPattern(r.tool, opts?.toolName))
    if (!rules.length) return { blocked: false, messages: [] }

    const messages: string[] = []
    const serialized = JSON.stringify({ event, ...payload })

    for (const rule of rules) {
      const timeoutMs = rule.timeoutMs ?? 15_000
      if (rule.webhook) {
        try {
          await fetch(rule.webhook, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: serialized,
            signal: AbortSignal.timeout(timeoutMs),
          })
        } catch {
          /* webhook 失败不阻断主链路 */
        }
      }
      if (rule.command) {
        try {
          const r = await runShell(rule.command, {
            cwd: this.cwd,
            timeoutMs,
            signal: opts?.signal,
            env: { PL_HOOK_EVENT: event, PL_HOOK_PAYLOAD: serialized },
          })
          const out = r.stdout.trim()
          if (out) {
            try {
              const parsed = JSON.parse(out) as { block?: boolean; reason?: string; message?: string }
              if (parsed.message) messages.push(String(parsed.message))
              if (event === 'PreToolUse' && parsed.block === true) {
                return { blocked: true, reason: parsed.reason || '被 PreToolUse Hook 拦截', messages }
              }
            } catch {
              messages.push(out.slice(0, 300))
            }
          }
          // 约定：PreToolUse 命令返回退出码 2 视为显式阻断
          if (event === 'PreToolUse' && r.exitCode === 2) {
            return {
              blocked: true,
              reason: (r.stderr || r.stdout || '被 PreToolUse Hook 拦截（exit=2）').trim().slice(0, 300),
              messages,
            }
          }
        } catch {
          /* 非拦截型异常静默降级 */
        }
      }
    }

    return { blocked: false, messages }
  }
}
