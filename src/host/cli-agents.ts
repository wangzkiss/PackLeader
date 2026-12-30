/**
 * Host 第三方 CLI Agent 命令处理器（Antigravity CLI: agy-status / agy-usage / agy-models / agy-login / agy-conversations）。
 */

import {
  compactAgyConversation,
  controlAgyServer,
  detectAgyCli,
  fetchAgyAccount,
  fetchAgyModels,
  fetchAgyUsage,
  launchAgyLogin,
  listAgyConversations,
} from '../llm/agy-cli.ts'
import type { SendEvent } from './protocol.ts'

const ACCOUNT_CACHE_TTL_MS = 5 * 60 * 1000
let cachedAgyAccount: { at: number; pathKey: string; value: Awaited<ReturnType<typeof fetchAgyAccount>> } | null = null

async function fetchAgyAccountCached(customPath?: string): Promise<Awaited<ReturnType<typeof fetchAgyAccount>> | undefined> {
  const key = customPath ?? ''
  if (cachedAgyAccount && cachedAgyAccount.pathKey === key && Date.now() - cachedAgyAccount.at < ACCOUNT_CACHE_TTL_MS) {
    return cachedAgyAccount.value
  }
  const value = await fetchAgyAccount(customPath).catch(() => undefined)
  if (value) cachedAgyAccount = { at: Date.now(), pathKey: key, value }
  return value
}

export async function handleAgyCommand(
  cmd: Record<string, unknown>,
  send: SendEvent,
  extra?: { addDirs?: string[]; agyPath?: string },
): Promise<boolean> {
  const customPath =
    typeof cmd.path === 'string' && cmd.path.trim()
      ? cmd.path.trim()
      : extra?.agyPath?.trim() || undefined
  switch (cmd.cmd) {
    case 'agy-status': {
      try {
        const st = await detectAgyCli(customPath)
        if (!st.installed) {
          send({
            type: 'agy-status',
            installed: false,
            path: '',
            agyPath: extra?.agyPath ?? '',
            addDirs: extra?.addDirs ?? [],
            serverRunning: false,
            serverStatus: 'not-installed',
            models: [],
            usage: [],
          })
          return true
        }
        const [accountRes, modelsRes, usageRes] = await Promise.allSettled([
          fetchAgyAccount(st.path),
          fetchAgyModels(st.path),
          fetchAgyUsage(st.path),
        ])
        const acc = accountRes.status === 'fulfilled'
          ? accountRes.value
          : { signedIn: false, account: '', authMethod: '' }
        send({
          type: 'agy-status',
          installed: true,
          path: st.path,
          agyPath: extra?.agyPath ?? '',
          serverRunning: st.serverRunning,
          serverStatus: st.serverStatus,
          ...(st.serverVersion ? { serverVersion: st.serverVersion } : {}),
          ...(st.serverAuth ? { serverAuth: st.serverAuth } : {}),
          ...(st.activeTurns !== undefined ? { activeTurns: st.activeTurns } : {}),
          serverUpdateAvailable: Boolean(st.serverUpdateAvailable),
          ...(st.serverUpdateHint ? { serverUpdateHint: st.serverUpdateHint } : {}),
          signedIn: acc.signedIn,
          account: acc.account,
          authMethod: acc.authMethod,
          models: modelsRes.status === 'fulfilled' ? modelsRes.value : [],
          usage: usageRes.status === 'fulfilled' ? usageRes.value : [],
          addDirs: extra?.addDirs ?? [],
          updatedAt: Date.now(),
          ...(usageRes.status === 'rejected'
            ? { usageError: (usageRes.reason as Error)?.message || '读取额度失败' }
            : {}),
        })
      } catch (e) {
        send({
          type: 'agy-status',
          installed: false,
          path: '',
          agyPath: extra?.agyPath ?? '',
          addDirs: extra?.addDirs ?? [],
          serverRunning: false,
          serverStatus: 'error',
          models: [],
          usage: [],
          error: (e as Error).message,
        })
      }
      return true
    }
    case 'agy-usage': {
      try {
        const [usage, acc] = await Promise.all([
          fetchAgyUsage(customPath),
          fetchAgyAccountCached(customPath),
        ])
        send({
          type: 'agy-usage',
          ok: true,
          usage,
          ...(acc ? { signedIn: acc.signedIn, account: acc.account, authMethod: acc.authMethod } : {}),
          updatedAt: Date.now(),
        })
      } catch (e) {
        send({ type: 'agy-usage', ok: false, usage: [], error: (e as Error).message })
      }
      return true
    }
    case 'agy-models': {
      try {
        const models = await fetchAgyModels(customPath)
        send({ type: 'agy-models', ok: true, models })
      } catch (e) {
        send({ type: 'agy-models', ok: false, models: [], error: (e as Error).message })
      }
      return true
    }
    case 'agy-login': {
      cachedAgyAccount = null
      const res = await launchAgyLogin(customPath)
      send({ type: 'agy-login', ...res })
      return true
    }
    case 'agy-conversations': {
      try {
        const conversations = await listAgyConversations(customPath)
        send({ type: 'agy-conversations', ok: true, conversations })
      } catch (e) {
        send({ type: 'agy-conversations', ok: false, conversations: [], error: (e as Error).message })
      }
      return true
    }
    case 'agy-server': {
      const act = cmd.action === 'stop' || cmd.action === 'restart' ? cmd.action : 'start'
      const res = await controlAgyServer(act, customPath)
      send({ type: 'agy-server', action: act, ...res })
      return true
    }
    case 'agy-compact': {
      const convId = typeof cmd.conversationId === 'string' ? cmd.conversationId.trim() : undefined
      const res = await compactAgyConversation(convId, customPath)
      send({ type: 'agy-compact', conversationId: convId ?? '', ...res })
      return true
    }
    default:
      return false
  }
}
