/**
 * 模型分级路由与供应商自动 Fallback 构造器：
 *   - fastLlm：为上下文压缩摘要、轻检索等后台任务提供廉价快模型客户端；
 *   - fallbackLlms：主供应商遇到 429/5xx/网络超时时按序自动降级重试的备用供应商列表。
 */

import { registerSecret } from '../core/redact.ts'
import type { ModelRoutesSettings, Provider, ReasoningEffort } from '../core/settings.ts'
import { reasoningExtraBody } from '../core/settings.ts'
import { OpenAiClient, resolveApiStyle } from './openai.ts'

export interface FallbackEntry {
  label: string
  client: OpenAiClient
}

export interface RoutedClients {
  fastLlm?: OpenAiClient
  fallbackLlms: FallbackEntry[]
}

export function buildRoutedClients(opts: {
  providers: readonly Provider[]
  primaryProviderId?: string
  routes?: ModelRoutesSettings
  reasoning?: ReasoningEffort
  timeouts?: { firstByteMs?: number; idleMs?: number; timeoutMs?: number }
}): RoutedClients {
  const { providers, primaryProviderId, routes, reasoning, timeouts } = opts
  if (!routes) return { fallbackLlms: [] }

  const isHttpProvider = (p: Provider): boolean => {
    const st = resolveApiStyle(p.baseURL, p.api)
    return st === 'openai' || st === 'openai-responses' || st === 'anthropic'
  }

  let fastLlm: OpenAiClient | undefined
  const fastModel = routes.fastModel?.trim()
  if (fastModel) {
    const p =
      (routes.fastProviderId ? providers.find((x) => x.id === routes.fastProviderId) : undefined) ??
      (primaryProviderId ? providers.find((x) => x.id === primaryProviderId) : undefined) ??
      providers[0]
    if (p && isHttpProvider(p)) {
      registerSecret(p.apiKey)
      fastLlm = new OpenAiClient({
        baseURL: p.baseURL,
        apiKey: p.apiKey,
        model: fastModel,
        api: p.api,
        ...(timeouts ?? {}),
      })
    }
  }

  const fallbackLlms: FallbackEntry[] = []
  const seen = new Set<string>(primaryProviderId ? [primaryProviderId] : [])
  for (const pid of routes.fallbackProviderIds ?? []) {
    if (!pid || seen.has(pid)) continue
    seen.add(pid)
    const p = providers.find((x) => x.id === pid)
    if (!p || !isHttpProvider(p)) continue
    registerSecret(p.apiKey)
    fallbackLlms.push({
      label: `${p.name || p.baseURL} (${p.model})`,
      client: new OpenAiClient({
        baseURL: p.baseURL,
        apiKey: p.apiKey,
        model: p.model,
        api: p.api,
        extraBody: reasoning ? reasoningExtraBody(reasoning) : undefined,
        ...(timeouts ?? {}),
      }),
    })
  }

  return { fastLlm, fallbackLlms }
}
