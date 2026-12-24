/**
 * Host 模型列表拉取处理器（list-models 单家与 all 并发拉取），
 * 统一使用 AbortController + Promise.race 严格限时且不阻塞主 stdin 循环。
 */

import { modelsOf, saveSettings, type Provider } from '../core/settings.ts'
import { fetchAgyModels } from '../llm/agy-cli.ts'
import { readLocalCodexModels } from '../llm/codex-cli.ts'
import { resolveApiStyle, type ApiStyle } from '../llm/openai.ts'
import type { SendEvent } from './protocol.ts'

export interface ListModelsDeps {
  dataDir: string
  defaultBaseURL: string
  defaultApiKey: string
  providerList: Provider[]
  activeId: string
  publicProvider: (p: Provider) => Record<string, unknown>
  send: SendEvent
}

const parseApi = (v: unknown): ApiStyle | undefined =>
  v === 'openai' || v === 'openai-responses' || v === 'anthropic' || v === 'codex-cli' || v === 'agy-cli' ? v : undefined

const clampTimeout = (v: unknown, fallback: number): number => {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(30_000, Math.max(2_000, Math.round(n)))
}

async function fetchModelsFrom(
  baseURL: string,
  apiKey: string,
  api: ApiStyle | undefined,
  timeoutMs: number,
): Promise<{ items: string[]; error?: string; timedOut?: boolean }> {
  const clean = baseURL.trim().replace(/\/+$/, '')
  const style = resolveApiStyle(clean, api)
  if (style === 'codex-cli' && /^codex:\/\//i.test(clean)) {
    return { items: await readLocalCodexModels() }
  }
  if (style === 'agy-cli' && /^agy:\/\//i.test(clean)) {
    try {
      const list = await fetchAgyModels()
      return { items: list.map((m) => m.id) }
    } catch (e) {
      return { items: [], error: (e as Error).message || '读取 Antigravity 模型列表失败' }
    }
  }
  try {
    const parsed = new URL(clean)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { items: [], error: '端点地址必须以 http:// 或 https:// 开头' }
    }
  } catch {
    return { items: [], error: '端点地址格式无效，请检查后再试' }
  }
  const cleanModelsBase = style === 'openai-responses' ? clean.replace(/\/responses$/i, '') : clean
  const endpoint =
    style === 'anthropic'
      ? /\/v\d+$/i.test(clean)
        ? `${clean}/models`
        : `${clean}/v1/models`
      : `${cleanModelsBase}/models`
  const headers: Record<string, string> =
    style === 'anthropic'
      ? { 'anthropic-version': '2023-06-01', ...(apiKey ? { 'x-api-key': apiKey } : {}) }
      : apiKey
        ? { authorization: `Bearer ${apiKey}` }
        : {}

  const secs = Math.max(1, Math.round(timeoutMs / 1000))
  const timeoutMsg = `获取模型超时（${secs} 秒），请检查端点地址或网络，也可直接手动添加模型`
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const timeoutPromise = new Promise<{ items: string[]; error: string; timedOut: true }>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
      resolve({ items: [], error: timeoutMsg, timedOut: true })
    }, timeoutMs)
    timer.unref?.()
  })

  const work = async (): Promise<{ items: string[]; error?: string; timedOut?: boolean }> => {
    try {
      const r = await fetch(endpoint, { headers, signal: controller.signal })
      const body = (await r.json().catch(() => ({}))) as {
        data?: Array<{ id?: string }>
        error?: { message?: string }
        message?: string
      }
      if (!r.ok) {
        if (style === 'anthropic' && (r.status === 404 || /not support/i.test(String(body.message ?? body.error?.message ?? '')))) {
          try {
            const origin = new URL(clean).origin
            for (const fb of [`${origin}/compatible-mode/v1/models`, `${origin}/v1/models`]) {
              if (fb === endpoint || controller.signal.aborted) continue
              const r2 = await fetch(fb, {
                headers: apiKey ? { authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey } : {},
                signal: controller.signal,
              })
              if (!r2.ok) continue
              const b2 = (await r2.json().catch(() => ({}))) as { data?: Array<{ id?: string }> }
              const items2 = (b2.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean).sort()
              if (items2.length) return { items: items2 }
            }
          } catch {
            if (timedOut || controller.signal.aborted) return { items: [], error: timeoutMsg, timedOut: true }
          }
          if (timedOut || controller.signal.aborted) return { items: [], error: timeoutMsg, timedOut: true }
          return { items: [], error: '该 Anthropic 端点不支持自动拉取模型列表，请直接在下方手动添加模型名' }
        }
        const msg = body.error?.message ?? body.message ?? '端点没有返回模型列表'
        return { items: [], error: `HTTP ${r.status}：${msg}` }
      }
      return { items: (body.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean).sort() }
    } catch (e) {
      const err = e as Error
      if (timedOut || controller.signal.aborted || err.name === 'TimeoutError' || err.name === 'AbortError') {
        return { items: [], error: timeoutMsg, timedOut: true }
      }
      return { items: [], error: err.message || '网络请求失败' }
    }
  }

  try {
    return await Promise.race([work(), timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function handleListModels(cmd: Record<string, unknown>, deps: ListModelsDeps): void {
  const { dataDir, providerList, activeId, publicProvider, send } = deps

  if (cmd.all) {
    const allTimeoutMs = clampTimeout(cmd.timeoutMs, 8_000)
    const targets = providerList.filter((p) => p.baseURL)
    void (async () => {
      const rows: Array<{ id: string; name: string; items: string[]; error?: string }> = []
      await Promise.all(
        targets.map(async (p) => {
          const row: { id: string; name: string; items: string[]; error?: string } = {
            id: p.id,
            name: p.name || p.baseURL,
            items: [],
          }
          try {
            const res = await fetchModelsFrom(p.baseURL, p.apiKey, p.api, allTimeoutMs)
            if (res.error) row.error = res.error
            else if (res.items.length) {
              p.models = res.items
              row.items = modelsOf(p)
            }
          } catch (e) {
            row.error = (e as Error).message
          }
          if (!row.items.length) row.items = modelsOf(p)
          rows.push(row)
        }),
      )
      rows.sort((a, b) => providerList.findIndex((p) => p.id === a.id) - providerList.findIndex((p) => p.id === b.id))
      if (rows.some((r) => !r.error && r.items.length)) {
        await saveSettings(dataDir, { providers: providerList }).catch(() => {})
      }
      send({
        type: 'models',
        items: rows.flatMap((r) => r.items),
        byProvider: rows,
        providers: providerList.map(publicProvider),
        activeProvider: activeId,
      })
    })()
    return
  }

  const requestId = typeof cmd.requestId === 'number' ? cmd.requestId : null
  const timeoutMs = clampTimeout(cmd.timeoutMs, 10_000)
  const wantProvider = String(cmd.providerId ?? '').trim()
  const fromList = wantProvider ? providerList.find((p) => p.id === wantProvider) : undefined
  const explicitUrl = String(cmd.baseURL ?? '').trim()
  const baseURL = explicitUrl || fromList?.baseURL || deps.defaultBaseURL
  const explicitKey = String(cmd.apiKey ?? '').trim()
  const apiKey = explicitKey || (fromList ? fromList.apiKey : explicitUrl ? '' : deps.defaultApiKey)
  const api = parseApi(cmd.api) ?? fromList?.api
  const ownerId = wantProvider ? (fromList?.id ?? wantProvider) : null

  void (async () => {
    const res = await fetchModelsFrom(baseURL, apiKey, api, timeoutMs)
    if (res.error) {
      if (requestId !== null) {
        send({
          type: 'models',
          requestId,
          items: [],
          error: res.error,
          timedOut: Boolean(res.timedOut),
          providerId: ownerId,
          providers: providerList.map(publicProvider),
          activeProvider: activeId,
        })
      } else {
        send({ type: 'error', message: `拉取失败：${res.error}` })
      }
      return
    }
    send({
      type: 'models',
      ...(requestId !== null ? { requestId } : {}),
      items: res.items,
      providerId: ownerId,
      providers: providerList.map(publicProvider),
      activeProvider: activeId,
    })
  })()
}
