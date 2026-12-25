/**
 * Host 配置、供应商、模型与 CLI Agent 配置命令处理器
 * （set-reasoning / mode / model / use-model / provider-* / load-config / config-active / config / codex-* / agy-path / agy-add-dirs / agy-resume-conv）。
 */

import type { Audit } from '../../core/audit.ts'
import { loadPlan, savePlan } from '../../core/plan.ts'
import { resolveLogsDir } from '../../core/perf.ts'
import { registerSecret } from '../../core/redact.ts'
import type { ReadModel } from '../../core/readmodel.ts'
import { Session } from '../../core/session.ts'
import {
  REASONING_LEVELS,
  cleanContextOverrides,
  contextWindowOf,
  llmTimeoutsOf,
  loadSettings,
  maskKey,
  modelsOf,
  normalizeProviders,
  providersOf,
  saveSettings,
  visionFrom,
  type Provider,
  type ReasoningEffort,
} from '../../core/settings.ts'
import { registerSkillSecrets, type SkillState } from '../../core/skills.ts'
import type { Mode } from '../../core/types.ts'
import { replayAgyConversation } from '../../llm/agy-cli.ts'
import { detectCodexCli, installCodexCli } from '../../llm/codex-cli.ts'
import { LLM_DEFAULT_TIMEOUTS, type OpenAiClient } from '../../llm/openai.ts'
import type { HostOpts, SendEvent } from '../protocol.ts'

export interface ConfigCommandCtx {
  opts: HostOpts
  llm: OpenAiClient
  audit: Audit
  readModel: ReadModel | null
  send: SendEvent
  getSession: () => Session
  setSession: (s: Session) => void
  getProviderList: () => Provider[]
  setProviderList: (list: Provider[]) => void
  getActiveId: () => string
  getReasoning: () => ReasoningEffort
  getAgyPath: () => string
  setAgyPath: (p: string) => void
  getAgyAddDirs: () => string[]
  setAgyAddDirs: (dirs: string[]) => void
  setSkillStates: (s: Record<string, SkillState> | undefined) => void
  setModeAll: (m: Mode) => void
  applyProvider: (p: Provider | undefined) => void
  publicProvider: (p: Provider) => Record<string, unknown>
  sessionLlmConfig: (forSession?: Session) => {
    provider: Provider | undefined
    providerId: string
    model: string
    baseURL: string
    apiKey: string
    reasoning: ReasoningEffort
    contextWindow: number | null
  }
  contextWindowFor: (model: string) => number | null
  attachReadModel: (s: Session) => void
  meta: () => { cwd: string; model: string; baseURL: string; mode: string; version: string }
  state: () => Record<string, unknown>
  rebuildAgent: (forSession?: Session) => Promise<void>
}

export function createConfigCommandHandler(ctx: ConfigCommandCtx): (cmd: Record<string, unknown>) => Promise<boolean> {
  let codexInstallPromise: Promise<void> | null = null

  return async (cmd: Record<string, unknown>): Promise<boolean> => {
    const {
      opts,
      llm,
      audit,
      readModel,
      send,
      getSession,
      setSession,
      getProviderList,
      setProviderList,
      getActiveId,
      getReasoning,
      getAgyPath,
      setAgyPath,
      getAgyAddDirs,
      setAgyAddDirs,
      setSkillStates,
      setModeAll,
      applyProvider,
      publicProvider,
      sessionLlmConfig,
      contextWindowFor,
      attachReadModel,
      meta,
      state,
      rebuildAgent,
    } = ctx

    switch (cmd.cmd) {
      case 'set-reasoning': {
        const want = String(cmd.reasoning ?? '').trim()
        if (!(REASONING_LEVELS as readonly string[]).includes(want)) {
          send({ type: 'error', message: `未知思考等级：${want}（可选 auto / low / medium / high）` })
          return true
        }
        const level = want as ReasoningEffort
        const session = getSession()
        session.meta = { ...session.meta, reasoning: level }
        try {
          session.meta = await Session.setMeta(opts.dataDir, session.id, { reasoning: level })
        } catch (e: unknown) {
          send({ type: 'notice', level: 'warn', message: `思考等级已生效，但没能存进本对话配置：${String(e)}` })
        }
        await rebuildAgent(session)
        send({ type: 'reasoning-level', session: session.id, reasoning: level })
        return true
      }
      case 'mode': {
        const m = String(cmd.mode ?? '') as Mode
        if (['read-only', 'plan', 'guarded', 'full'].includes(m)) {
          setModeAll(m)
          void saveSettings(opts.dataDir, { mode: m }).catch(() => {})
          send({ type: 'mode', mode: m })
        } else {
          send({ type: 'error', message: `未知权限档：${m}` })
        }
        return true
      }
      case 'plan-approve': {
        const session = getSession()
        const plan = await loadPlan(opts.dataDir, session.id)
        if (!plan) {
          send({ type: 'error', message: '当前会话尚未生成可批准的计划' })
          return true
        }
        const saved = await savePlan(opts.dataDir, { ...plan, status: 'approved' })
        const targetMode: Mode = cmd.targetMode === 'full' ? 'full' : 'guarded'
        setModeAll(targetMode)
        void saveSettings(opts.dataDir, { mode: targetMode }).catch(() => {})
        send({ type: 'mode', mode: targetMode })
        send({ type: 'plan-approved', session: session.id, plan: saved.plan, targetMode })
        send({ type: 'notice', text: `已批准计划《${saved.plan.title}》并切换至 ${targetMode} 模式` })
        return true
      }
      case 'model': {
        const m = String(cmd.model ?? '').trim()
        if (m) {
          const session = getSession()
          session.meta = { ...session.meta, model: m }
          try {
            session.meta = await Session.setMeta(opts.dataDir, session.id, { model: m })
          } catch {
            /* 落盘失败仍保留内存态 */
          }
          await rebuildAgent(session)
          const eff = sessionLlmConfig(session)
          send({
            type: 'model',
            session: session.id,
            model: eff.model,
            providerId: eff.providerId,
            contextWindow: eff.contextWindow,
          })
        }
        return true
      }
      case 'use-model': {
        const wantPid = String(cmd.providerId ?? '').trim()
        const wantModel = String(cmd.model ?? '').trim()
        if (!wantModel) {
          send({ type: 'error', message: '没有指定模型' })
          return true
        }
        const session = getSession()
        const providerList = getProviderList()
        const activeId = getActiveId()
        const curEff = sessionLlmConfig(session)
        const target = wantPid
          ? providerList.find((p) => p.id === wantPid)
          : providerList.find((p) => p.id === curEff.providerId) ?? providerList.find((p) => p.id === activeId)
        if (!target) {
          send({ type: 'error', message: '找不到这个供应商（可能在设置里被删了），重开一下模型菜单' })
          return true
        }
        session.meta = { ...session.meta, providerId: target.id, model: wantModel }
        try {
          session.meta = await Session.setMeta(opts.dataDir, session.id, { providerId: target.id, model: wantModel })
        } catch (e) {
          send({ type: 'error', message: `本对话模型已切换，但没写进磁盘：${(e as Error).message}` })
        }
        await rebuildAgent(session)
        send({
          type: 'model',
          session: session.id,
          model: wantModel,
          providerId: target.id,
          providerName: target.name || target.baseURL,
          contextWindow: contextWindowOf(target, wantModel) ?? null,
        })
        return true
      }
      case 'provider-use': {
        const providerList = getProviderList()
        const p = providerList.find((x) => x.id === String(cmd.id ?? ''))
        if (!p) {
          send({ type: 'error', message: '找不到这家供应商' })
          return true
        }
        applyProvider(p)
        try {
          await saveSettings(opts.dataDir, {
            providers: providerList,
            activeProvider: p.id,
            baseURL: p.baseURL,
            apiKey: p.apiKey,
            model: p.model,
          })
          await rebuildAgent()
          send({
            type: 'config',
            reasoning: getReasoning(),
            baseURL: p.baseURL,
            model: p.model,
            apiKeyMasked: maskKey(p.apiKey),
            hasKey: Boolean(p.apiKey),
            providers: providerList.map(publicProvider),
            activeProvider: p.id,
            contextWindow: contextWindowFor(p.model) ?? null,
            saved: true,
          })
        } catch (e) {
          send({ type: 'error', message: `切换供应商失败：${(e as Error).message}` })
        }
        return true
      }
      case 'codex-status': {
        void (async () => {
          const st = await detectCodexCli(opts.dataDir)
          send({
            type: 'codex-status',
            installed: st.installed,
            version: st.version,
            source: st.source,
            path: st.path,
            installing: Boolean(codexInstallPromise),
          })
        })()
        return true
      }
      case 'codex-install': {
        if (codexInstallPromise) {
          send({ type: 'codex-status', installing: true, progress: '正在安装 Codex CLI，请稍候…' })
          return true
        }
        send({ type: 'codex-status', installing: true, progress: '正在准备下载安装 @openai/codex…' })
        codexInstallPromise = (async () => {
          try {
            const st = await installCodexCli(opts.dataDir, {
              onProgress: (progress) => send({ type: 'codex-status', installing: true, progress }),
            })
            send({
              type: 'codex-status',
              installed: st.installed,
              version: st.version,
              source: st.source,
              path: st.path,
              installing: false,
              justInstalled: true,
            })
          } catch (e) {
            const cur = await detectCodexCli(opts.dataDir).catch(() => ({
              installed: false,
              version: '',
              source: '' as const,
              path: '',
            }))
            send({
              type: 'codex-status',
              installed: cur.installed,
              version: cur.version,
              source: cur.source,
              path: cur.path,
              installing: false,
              error: (e as Error).message,
            })
          } finally {
            codexInstallPromise = null
          }
        })()
        return true
      }
      case 'agy-path': {
        const nextPath = typeof cmd.path === 'string' ? cmd.path.trim() : ''
        setAgyPath(nextPath)
        try {
          await saveSettings(opts.dataDir, { agyPath: nextPath })
          send({ type: 'agy-path', ok: true, agyPath: nextPath })
        } catch (e) {
          send({ type: 'agy-path', ok: false, agyPath: nextPath, error: (e as Error).message })
        }
        return true
      }
      case 'agy-add-dirs': {
        const rawDirs = Array.isArray(cmd.dirs) ? (cmd.dirs as unknown[]) : []
        const seen = new Set<string>()
        const next: string[] = []
        for (const item of rawDirs) {
          const s = String(item ?? '').trim()
          if (!s) continue
          const k = process.platform === 'win32' ? s.toLowerCase() : s
          if (seen.has(k)) continue
          seen.add(k)
          next.push(s)
        }
        const trimmed = next.slice(0, 12)
        setAgyAddDirs(trimmed)
        try {
          const cur = await loadSettings(opts.dataDir)
          await saveSettings(opts.dataDir, { ...cur, agyAddDirs: trimmed })
          send({ type: 'agy-add-dirs', ok: true, addDirs: trimmed })
        } catch (e) {
          send({ type: 'agy-add-dirs', ok: false, addDirs: getAgyAddDirs(), error: (e as Error).message })
        }
        return true
      }
      case 'agy-resume-conv': {
        const convId = String(cmd.conversationId ?? '').trim()
        const title = String(cmd.title ?? '').trim()
        const providerId = String(cmd.providerId ?? '').trim()
        const model = String(cmd.model ?? '').trim()
        if (!convId) return true
        const nextSession = await Session.create(opts.dataDir, meta())
        setSession(nextSession)
        const patch = {
          cwd: opts.root,
          agyConversationId: convId,
          ...(title ? { title: `[AGY] ${title}` } : {}),
          ...(providerId ? { providerId } : {}),
          ...(model ? { model } : {}),
        }
        await Session.setMeta(opts.dataDir, nextSession.id, patch)
        Object.assign(nextSession.meta, patch)
        attachReadModel(nextSession)
        let replayedTurns = 0
        let replayErr = ''
        try {
          const rep = await replayAgyConversation({
            conversationId: convId,
            cwd: opts.root,
            session: nextSession,
            customPath: getAgyPath() || undefined,
            timeoutMs: 20_000,
          })
          replayedTurns = rep.turns
          if (!title && rep.title) {
            const nextTitle = `[AGY] ${rep.title}`
            await Session.setMeta(opts.dataDir, nextSession.id, { title: nextTitle })
            nextSession.meta.title = nextTitle
          }
          await nextSession.flushIndex().catch(() => {})
        } catch (e) {
          replayErr = (e as Error).message
        }
        await rebuildAgent()
        send(state())
        const items = await Session.list(opts.dataDir)
        readModel?.syncMeta(items)
        send({ type: 'sessions', items })
        send({
          type: 'notice',
          text:
            replayedTurns > 0
              ? `已续接 Antigravity 会话 ${convId.slice(0, 8)}…，已回放 ${replayedTurns} 轮历史消息`
              : replayErr
                ? `已关联 Antigravity 会话 ${convId.slice(0, 8)}…（历史回放失败：${replayErr}），可直接继续对话`
                : `已关联 Antigravity 会话 ${convId.slice(0, 8)}…，直接发送消息即可继续对话`,
        })
        return true
      }
      case 'provider-add': {
        const requestId = typeof cmd.requestId === 'number' ? cmd.requestId : undefined
        const silent = cmd.silent === true
        const url = String(cmd.baseURL ?? '').trim()
        if (!url) {
          send({ type: 'error', message: '端点地址不能为空' })
          return true
        }
        const rawModels = Array.isArray(cmd.models)
          ? cmd.models.map((x) => String(x ?? '').trim()).filter(Boolean)
          : []
        const dedupModels = rawModels.filter((m, idx) => rawModels.indexOf(m) === idx)
        const p: Provider = {
          id: `p-${Date.now().toString(36)}`,
          name: String(cmd.name ?? '').trim(),
          baseURL: url,
          apiKey: String(cmd.apiKey ?? '').trim(),
          model: String(cmd.model ?? '').trim() || dedupModels[0] || 'deepseek-chat',
          ...(cmd.api === 'openai' ||
          cmd.api === 'openai-responses' ||
          cmd.api === 'anthropic' ||
          cmd.api === 'codex-cli' ||
          cmd.api === 'agy-cli'
            ? { api: cmd.api }
            : {}),
        }
        if (dedupModels.length) p.models = modelsOf({ ...p, models: dedupModels })
        const cw = Number(cmd.contextWindow)
        if (Number.isSafeInteger(cw) && cw > 0) p.contextWindow = cw
        if (Object.prototype.hasOwnProperty.call(cmd, 'modelContextWindows')) {
          const overrides = cleanContextOverrides(cmd.modelContextWindows)
          if (overrides) p.modelContextWindows = overrides
        }
        const nextList = [...getProviderList(), p]
        setProviderList(nextList)
        registerSecret(p.apiKey)
        applyProvider(p)
        if (typeof cmd.verify === 'string') opts.verify = cmd.verify.trim()
        if (typeof cmd.vision === 'boolean') opts.vision = cmd.vision
        const logsDirInput = typeof cmd.logsDir === 'string' ? cmd.logsDir.trim() : undefined
        try {
          await saveSettings(opts.dataDir, {
            providers: nextList,
            activeProvider: p.id,
            baseURL: p.baseURL,
            apiKey: p.apiKey,
            model: p.model,
            ...(typeof cmd.verify === 'string' ? { verify: opts.verify } : {}),
            ...(typeof cmd.vision === 'boolean' ? { vision: opts.vision } : {}),
            ...(logsDirInput !== undefined ? { logsDir: logsDirInput } : {}),
          })
          if (logsDirInput !== undefined) opts.logsDir = logsDirInput
          await rebuildAgent()
          send({
            type: 'config',
            ...(requestId !== undefined ? { requestId } : {}),
            ...(silent ? { silent: true } : {}),
            reasoning: getReasoning(),
            baseURL: p.baseURL,
            model: p.model,
            apiKeyMasked: maskKey(p.apiKey),
            hasKey: Boolean(p.apiKey),
            verify: opts.verify,
            vision: opts.vision,
            logsDir: logsDirInput !== undefined ? resolveLogsDir({ logsDir: logsDirInput }) : audit.logsDir,
            providers: nextList.map(publicProvider),
            activeProvider: p.id,
            contextWindow: contextWindowFor(p.model) ?? null,
            saved: true,
          })
        } catch (e) {
          send({ type: 'error', message: `保存新供应商失败：${(e as Error).message}` })
        }
        return true
      }
      case 'provider-remove': {
        const id = String(cmd.id ?? '')
        const curList = getProviderList()
        if (curList.length <= 1) {
          send({ type: 'error', message: '至少保留一家供应商' })
          return true
        }
        const nextList = curList.filter((x) => x.id !== id)
        setProviderList(nextList)
        if (id === getActiveId()) applyProvider(nextList[0])
        try {
          const cur = nextList.find((x) => x.id === getActiveId()) ?? nextList[0]!
          await saveSettings(opts.dataDir, {
            providers: nextList,
            activeProvider: cur.id,
            baseURL: cur.baseURL,
            apiKey: cur.apiKey,
            model: cur.model,
          })
          await rebuildAgent()
          send({
            type: 'config',
            reasoning: getReasoning(),
            baseURL: cur.baseURL,
            model: cur.model,
            apiKeyMasked: maskKey(cur.apiKey),
            hasKey: Boolean(cur.apiKey),
            providers: nextList.map(publicProvider),
            activeProvider: cur.id,
            contextWindow: contextWindowFor(cur.model) ?? null,
            saved: true,
          })
        } catch (e) {
          send({ type: 'error', message: `删除供应商失败：${(e as Error).message}` })
        }
        return true
      }
      case 'load-config': {
        const saved = await loadSettings(opts.dataDir)
        const { list: providers, active } = providersOf(saved)
        setProviderList(providers)
        applyProvider(providers.find((p) => p.id === active))
        opts.verify = saved.verify ?? ''
        opts.vision = visionFrom(saved)
        setSkillStates(saved.skills)
        registerSkillSecrets(saved.skills)
        opts.llmTimeouts = llmTimeoutsOf(saved)
        llm.cfg.firstByteMs = opts.llmTimeouts.firstByteMs ?? LLM_DEFAULT_TIMEOUTS.firstByteMs
        llm.cfg.idleMs = opts.llmTimeouts.idleMs ?? LLM_DEFAULT_TIMEOUTS.idleMs
        llm.cfg.timeoutMs = opts.llmTimeouts.timeoutMs ?? LLM_DEFAULT_TIMEOUTS.timeoutMs
        await rebuildAgent()
        for (const p of providers) registerSecret(p.apiKey)
        send({
          type: 'config-loaded',
          baseURL: opts.baseURL,
          model: llm.cfg.model,
          apiKeyMasked: maskKey(opts.apiKey),
          hasKey: Boolean(opts.apiKey),
          verify: opts.verify,
          vision: opts.vision,
          logsDir: audit.logsDir,
          providers: providers.map(publicProvider),
          activeProvider: active,
          contextWindow: contextWindowOf(providers.find((p) => p.id === active), String(llm.cfg.model)),
          firstByteSecs: Math.round((llm.cfg.firstByteMs ?? LLM_DEFAULT_TIMEOUTS.firstByteMs) / 1000),
          idleSecs: Math.round((llm.cfg.idleMs ?? LLM_DEFAULT_TIMEOUTS.idleMs) / 1000),
          requestSecs: Math.round((llm.cfg.timeoutMs ?? LLM_DEFAULT_TIMEOUTS.timeoutMs) / 1000),
          budget: saved.budget ?? null,
          permissionRules: saved.permissionRules ?? null,
          routes: saved.routes ?? null,
        })
        return true
      }
      case 'config-active': {
        const requestId = typeof cmd.requestId === 'number' ? cmd.requestId : undefined
        const silent = cmd.silent === true
        const activeId = getActiveId()
        const wantId = String(cmd.id ?? '').trim() || activeId
        let providerList = getProviderList()
        let p = providerList.find((x) => x.id === wantId)
        const url = String(cmd.baseURL ?? '').trim()
        const key = String(cmd.apiKey ?? '').trim()
        const model = String(cmd.model ?? '').trim()
        if (!p) {
          if (!url) {
            if (typeof cmd.vision === 'boolean') {
              opts.vision = cmd.vision
              try {
                await saveSettings(opts.dataDir, { vision: opts.vision })
                await rebuildAgent()
                send({
                  type: 'config',
                  ...(requestId !== undefined ? { requestId } : {}),
                  ...(silent ? { silent: true } : {}),
                  reasoning: getReasoning(),
                  baseURL: opts.baseURL,
                  model: llm.cfg.model,
                  apiKeyMasked: maskKey(opts.apiKey),
                  hasKey: Boolean(opts.apiKey),
                  verify: opts.verify,
                  vision: opts.vision,
                  logsDir: audit.logsDir,
                  providers: providerList.map(publicProvider),
                  activeProvider: activeId,
                  contextWindow: contextWindowFor(llm.cfg.model) ?? null,
                  saved: true,
                })
              } catch (e) {
                send({ type: 'error', message: `配置已生效，但没写进磁盘：${(e as Error).message}` })
              }
              return true
            }
            send({ type: 'error', message: '没有可编辑的供应商' })
            return true
          }
          p = {
            id: `p-${Date.now().toString(36)}`,
            name: String(cmd.name ?? '').trim(),
            baseURL: url,
            apiKey: key,
            model: model || 'deepseek-chat',
            ...(cmd.api === 'openai' ||
            cmd.api === 'openai-responses' ||
            cmd.api === 'anthropic' ||
            cmd.api === 'codex-cli' ||
            cmd.api === 'agy-cli'
              ? { api: cmd.api }
              : {}),
          }
          providerList = [...providerList, p]
          setProviderList(providerList)
        } else {
          if (url) p.baseURL = url
          if (key) p.apiKey = key
          else if (cmd.clearApiKey === true) p.apiKey = ''
          if (model) p.model = model
          if (typeof cmd.name === 'string') p.name = cmd.name.trim()
          if (Object.prototype.hasOwnProperty.call(cmd, 'api')) {
            if (
              cmd.api === 'openai' ||
              cmd.api === 'openai-responses' ||
              cmd.api === 'anthropic' ||
              cmd.api === 'codex-cli' ||
              cmd.api === 'agy-cli'
            ) {
              p.api = cmd.api
            } else delete p.api
          }
        }
        if (Object.prototype.hasOwnProperty.call(cmd, 'contextWindow')) {
          const cw = Number(cmd.contextWindow)
          if (Number.isSafeInteger(cw) && cw > 0) p.contextWindow = cw
          else delete p.contextWindow
        }
        if (Object.prototype.hasOwnProperty.call(cmd, 'modelContextWindows')) {
          const overrides = cleanContextOverrides(cmd.modelContextWindows)
          if (overrides) p.modelContextWindows = overrides
          else delete p.modelContextWindows
        }
        if (Array.isArray(cmd.models)) {
          const cleaned = cmd.models
            .map((x) => String(x ?? '').trim())
            .filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx)
          if (cleaned.length) {
            if (!p.model) p.model = cleaned[0]!
            p.models = modelsOf({ ...p, models: cleaned })
          } else {
            p.models = modelsOf({ ...p, models: undefined })
          }
        } else {
          p.models = modelsOf(p)
        }
        if (typeof cmd.verify === 'string') opts.verify = cmd.verify.trim()
        if (typeof cmd.vision === 'boolean') opts.vision = cmd.vision
        const logsDirInput = typeof cmd.logsDir === 'string' ? cmd.logsDir.trim() : undefined
        applyProvider(p)
        for (const x of providerList) registerSecret(x.apiKey)
        try {
          await saveSettings(opts.dataDir, {
            providers: providerList,
            activeProvider: p.id,
            baseURL: p.baseURL,
            apiKey: p.apiKey,
            model: p.model,
            verify: opts.verify,
            vision: opts.vision,
            ...(logsDirInput !== undefined ? { logsDir: logsDirInput } : {}),
          })
          if (logsDirInput !== undefined) opts.logsDir = logsDirInput
          await rebuildAgent()
          send({
            type: 'config',
            ...(requestId !== undefined ? { requestId } : {}),
            ...(silent ? { silent: true } : {}),
            reasoning: getReasoning(),
            baseURL: p.baseURL,
            model: p.model,
            apiKeyMasked: maskKey(p.apiKey),
            hasKey: Boolean(p.apiKey),
            verify: opts.verify,
            vision: opts.vision,
            logsDir: logsDirInput !== undefined ? resolveLogsDir({ logsDir: logsDirInput }) : audit.logsDir,
            providers: providerList.map(publicProvider),
            activeProvider: p.id,
            contextWindow: contextWindowFor(p.model) ?? null,
            saved: true,
          })
        } catch (e) {
          send({ type: 'error', message: `配置已生效，但没写进磁盘：${(e as Error).message}` })
        }
        return true
      }
      case 'config': {
        const providerList = getProviderList()
        const hasProviders = Array.isArray(cmd.providers)
        const formUrl = String(cmd.baseURL ?? '').trim()
        const formKey = String(cmd.apiKey ?? '').trim()
        const clearApiKey = cmd.clearApiKey === true
        const formModel = String(cmd.model ?? '').trim()
        const wantId = String(cmd.activeProvider ?? '').trim()
        const hasVerify = Object.prototype.hasOwnProperty.call(cmd, 'verify')
        const verify = String(cmd.verify ?? '').trim()
        const hasVision = Object.prototype.hasOwnProperty.call(cmd, 'vision')
        const hasContextWindow = Object.prototype.hasOwnProperty.call(cmd, 'contextWindow')
        const hasCtxOverrides = Object.prototype.hasOwnProperty.call(cmd, 'modelContextWindows')
        const ctxOverrides = cleanContextOverrides(cmd.modelContextWindows) ?? {}
        const hasLogsDir = Object.prototype.hasOwnProperty.call(cmd, 'logsDir')
        const logsDirInput = String(cmd.logsDir ?? '').trim()

        let incoming: Provider[] = hasProviders ? normalizeProviders(cmd.providers as Provider[]) : providerList
        let picked = incoming.find((p) => p.id === wantId) ?? incoming[0]
        if (picked && hasProviders) {
          if (formUrl) picked.baseURL = formUrl
          if (formKey) picked.apiKey = formKey
          else if (clearApiKey) picked.apiKey = ''
          if (formModel) picked.model = formModel
          if (hasContextWindow) {
            if (Number.isSafeInteger(Number(cmd.contextWindow)) && Number(cmd.contextWindow) > 0) {
              picked.contextWindow = Number(cmd.contextWindow)
            } else delete picked.contextWindow
          }
          if (hasCtxOverrides) {
            if (Object.keys(ctxOverrides).length) picked.modelContextWindows = ctxOverrides
            else delete picked.modelContextWindows
          }
        }
        if (!picked && !formUrl) {
          send({ type: 'error', message: '至少配一个供应商：端点地址不能为空' })
          return true
        }
        if (!picked) {
          picked = { id: `p-${Date.now().toString(36)}`, name: '', baseURL: formUrl, apiKey: formKey, model: formModel }
          incoming = [picked]
        }
        if (!picked.apiKey && !clearApiKey) {
          const prev = providerList.find((p) => p.id === picked!.id)
          if (prev?.apiKey) picked.apiKey = prev.apiKey
        }
        if (!incoming.some((p) => p.id === picked!.id)) incoming.unshift(picked)
        for (const p of incoming) {
          const prev = providerList.find((x) => x.id === p.id)
          if (p.id !== picked!.id) {
            if (p.contextWindow === undefined && prev?.contextWindow) p.contextWindow = prev.contextWindow
            if (p.modelContextWindows === undefined && prev?.modelContextWindows) {
              p.modelContextWindows = prev.modelContextWindows
            }
          }
          if (p.models?.length) continue
          if (prev?.models?.length) p.models = modelsOf({ ...p, models: prev.models })
        }
        if (picked.models?.length) picked.models = modelsOf(picked)
        setProviderList(incoming)
        applyProvider(picked)
        for (const p of incoming) registerSecret(p.apiKey)
        if (hasVerify) opts.verify = verify
        if (hasVision) opts.vision = Boolean(cmd.vision)
        try {
          await saveSettings(opts.dataDir, {
            providers: incoming,
            activeProvider: picked.id,
            baseURL: picked.baseURL,
            apiKey: picked.apiKey,
            model: picked.model,
            verify: hasVerify ? verify : undefined,
            vision: hasVision ? Boolean(cmd.vision) : undefined,
            logsDir: hasLogsDir ? logsDirInput : undefined,
          })
          if (hasLogsDir) opts.logsDir = logsDirInput
          await rebuildAgent()
          send({
            type: 'config',
            reasoning: getReasoning(),
            baseURL: opts.baseURL,
            model: llm.cfg.model,
            apiKeyMasked: maskKey(opts.apiKey),
            verify: opts.verify,
            vision: opts.vision,
            saved: true,
            logsDir: hasLogsDir ? resolveLogsDir({ logsDir: logsDirInput }) : audit.logsDir,
            contextWindow: contextWindowFor(llm.cfg.model) ?? null,
            providers: incoming.map(publicProvider),
            activeProvider: getActiveId(),
          })
        } catch (e) {
          send({ type: 'error', message: `配置已生效，但没写进磁盘：${(e as Error).message}` })
        }
        return true
      }
      default:
        return false
    }
  }
}
