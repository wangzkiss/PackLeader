import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Audit } from '../src/core/audit.ts'
import { Session } from '../src/core/session.ts'
import { loadSettings, saveSettings } from '../src/core/settings.ts'
import { OpenAiClient, resolveApiStyle } from '../src/llm/openai.ts'
import { buildCodexArgs, codexSandboxOf, parseCodexLine, runCodexTurn } from '../src/llm/codex-cli.ts'

describe('Codex CLI 协议识别与参数构造', () => {
  it('按 baseURL 自动识别 /codex 与 codex:// 端点，并支持显式覆盖', () => {
    assert.equal(resolveApiStyle('https://new.sharedchat.cc/codex'), 'codex-cli')
    assert.equal(resolveApiStyle('https://example.com/codex/v1'), 'codex-cli')
    assert.equal(resolveApiStyle('codex://local'), 'codex-cli')
    assert.equal(resolveApiStyle('https://custom.relay/v1', 'codex-cli'), 'codex-cli')
    assert.equal(resolveApiStyle('https://new.sharedchat.cc/codex', 'openai'), 'openai')
  })

  it('settings 正确持久化 codex-cli 协议字段', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pl-codex-cfg-'))
    await saveSettings(dir, {
      providers: [
        {
          id: 'p-codex',
          name: 'Codex 本地',
          baseURL: 'https://new.sharedchat.cc/codex',
          apiKey: 'sk-test-codex',
          model: 'gpt-5.4',
          api: 'codex-cli',
        },
      ],
      activeProvider: 'p-codex',
    })
    const loaded = await loadSettings(dir)
    assert.equal(loaded.providers?.[0]?.api, 'codex-cli')
  })

  it('buildCodexArgs 首轮与 resume 参数正确，且 API Key 仅走环境变量不进命令行', () => {
    assert.equal(codexSandboxOf('read-only'), 'read-only')
    assert.equal(codexSandboxOf('guarded'), 'workspace-write')
    assert.equal(codexSandboxOf('full'), 'danger-full-access')

    const first = buildCodexArgs({
      cwd: 'D:\\work\\demo',
      model: 'gpt-5.4',
      baseURL: 'https://new.sharedchat.cc/codex',
      apiKey: 'sk-secret-never-in-argv',
      mode: 'guarded',
      reasoning: 'high',
      imagePaths: ['D:\\tmp\\a.png'],
    })
    assert.equal(first.args[0], 'exec')
    assert.ok(first.args.includes('--json'))
    assert.ok(first.args.includes('-s') && first.args.includes('workspace-write'))
    assert.ok(first.args.includes('-m') && first.args.includes('gpt-5.4'))
    assert.ok(first.args.includes('-i') && first.args.includes('D:\\tmp\\a.png'))
    assert.ok(first.args.some((a) => a.includes('model_providers.packleader.base_url="https://new.sharedchat.cc/codex"')))
    assert.ok(first.args.some((a) => a.includes('model_reasoning_effort="high"')))
    assert.equal(first.args.some((a) => a.includes('sk-secret-never-in-argv')), false, 'API Key 绝不能出现在命令行参数中')
    assert.equal(first.envPatch.PACKLEADER_CODEX_API_KEY, 'sk-secret-never-in-argv')

    const resume = buildCodexArgs({
      cwd: 'D:\\work\\demo',
      model: 'gpt-5.4',
      baseURL: 'codex://local',
      apiKey: '',
      mode: 'read-only',
      threadId: '01999999-aaaa-bbbb-cccc-1234567890ab',
    })
    assert.equal(resume.args[0], 'exec')
    assert.equal(resume.args[1], 'resume')
    assert.ok(resume.args.includes('01999999-aaaa-bbbb-cccc-1234567890ab'))
    assert.equal(resume.args.some((a) => a.includes('model_provider=')), false, 'codex://local 不应覆盖本机 ~/.codex 配置')
    assert.deepEqual(resume.envPatch, {})
  })
})

describe('Codex CLI 流式执行与多轮续聊', () => {
  it('runCodexTurn 将 JSONL 映射为会话/审计/Renderer 事件，并在第二轮自动 resume', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pl-codex-run-'))
    const mockScript = join(dir, 'fake-codex.mjs')
    // 模拟 codex exec --json 与 codex exec resume --json 的输出
    await writeFile(
      mockScript,
      `
let prompt = ''
for await (const c of process.stdin) prompt += c
const argv = process.argv.slice(2)
const isResume = argv[0] === 'exec' && argv[1] === 'resume'
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
if (!isResume) {
  emit({ type: 'thread.started', thread_id: 'thr-test-001' })
  emit({ type: 'turn.started' })
  emit({ type: 'item.completed', item: { id: 'w0', type: 'error', message: 'Model metadata for \`gpt-x\` not found.' } })
  emit({ type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: '先检查文件' } })
  emit({ type: 'item.started', item: { id: 'cmd1', type: 'command_execution', command: 'echo hi', status: 'in_progress' } })
  emit({ type: 'item.completed', item: { id: 'cmd1', type: 'command_execution', command: 'echo hi', aggregated_output: 'hi\\n', exit_code: 0, status: 'completed' } })
  emit({ type: 'item.completed', item: { id: 'fc1', type: 'file_change', changes: [{ path: 'a.ts', kind: 'update' }], status: 'completed' } })
  emit({ type: 'item.completed', item: { id: 'td1', type: 'todo_list', items: [{ text: '步骤1', completed: true }] } })
  emit({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '第一轮完成：' + prompt.trim() } })
  emit({ type: 'turn.completed', usage: { input_tokens: 300, cached_input_tokens: 50, output_tokens: 40 } })
} else {
  const tid = argv[argv.length - 2]
  emit({ type: 'thread.started', thread_id: tid })
  emit({ type: 'turn.started' })
  emit({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: '续聊成功(' + tid + ')：' + prompt.trim() } })
  emit({ type: 'turn.completed', usage: { input_tokens: 400, cached_input_tokens: 200, output_tokens: 25 } })
}
`,
      'utf8',
    )

    const session = await Session.create(dir, {
      cwd: dir,
      model: 'gpt-5.4',
      baseURL: 'https://new.sharedchat.cc/codex',
      mode: 'guarded',
      version: '0.1.0',
    })
    const audit = await Audit.open(join(dir, 'audit.sqlite'), { logsDir: join(dir, 'logs') })

    const seen: { text: string[]; reasoning: string[]; tools: string[]; notices: string[]; usage: number[] } = {
      text: [],
      reasoning: [],
      tools: [],
      notices: [],
      usage: [],
    }
    const renderer = {
      onText: (t: string) => seen.text.push(t),
      onReasoning: (r: string) => seen.reasoning.push(r),
      onToolEnd: (c: { name: string }) => seen.tools.push(c.name),
      onNotice: (n: string) => seen.notices.push(n),
      onUsage: (u: { prompt: number }) => seen.usage.push(u.prompt),
    }

    try {
      const r1 = await runCodexTurn(
        {
          dataDir: dir,
          cwd: dir,
          session,
          audit,
          mode: 'guarded',
          model: 'gpt-5.4',
          baseURL: 'https://new.sharedchat.cc/codex',
          apiKey: 'sk-test',
          renderer,
          commandOverride: { command: process.execPath, prefixArgs: [mockScript] },
        },
        '你好',
      )

      assert.equal(r1.reason, 'done')
      assert.equal(r1.text, '第一轮完成：你好')
      assert.equal(r1.toolCalls, 2, 'shell + edit 两次工具调用')
      assert.equal(session.meta.codexThreadId, 'thr-test-001', '应自动持久化 thread_id 供多轮续聊')
      assert.deepEqual(seen.reasoning, ['先检查文件'])
      assert.ok(seen.tools.includes('shell') && seen.tools.includes('edit') && seen.tools.includes('todo_write'))
      assert.equal(seen.notices.length, 0, '无害的 metadata warning 不应打扰用户')
      assert.deepEqual(seen.usage, [300])

      // 第二轮应自动带着 thr-test-001 走 resume
      const r2 = await runCodexTurn(
        {
          dataDir: dir,
          cwd: dir,
          session,
          audit,
          mode: 'guarded',
          model: 'gpt-5.4',
          baseURL: 'https://new.sharedchat.cc/codex',
          apiKey: 'sk-test',
          renderer,
          commandOverride: { command: process.execPath, prefixArgs: [mockScript] },
        },
        '继续',
      )
      assert.equal(r2.reason, 'done')
      assert.equal(r2.text, '续聊成功(thr-test-001)：继续')
      assert.deepEqual(seen.usage, [300, 400])

      // 审计与会话日志均已落盘
      assert.equal(parseCodexLine('not json'), null)
      assert.equal(session.events.filter((e) => e.kind === 'llm/usage').length, 2)
    } finally {
      audit.close()
    }
  })

  it('OpenAiClient 遇到 HTTP 200 非 SSE JSON 错误体时直接抛出真实错误消息而非空响应', async () => {
    const srv = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ code: 0, msg: '该接口未接入公益站独立网关，旧转发链路已关闭', data: null }))
    })
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()))
    const { port } = srv.address() as AddressInfo
    try {
      const client = new OpenAiClient({
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-x',
        model: 'demo',
        api: 'openai',
        retries: 0,
      })
      await assert.rejects(
        () => client.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
        /该接口未接入公益站独立网关/,
      )
    } finally {
      await new Promise<void>((ok) => srv.close(() => ok()))
    }
  })

  it('Codex 503 且没有输出时自动重试一次，不重复执行已有输出的任务', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pl-codex-retry-'))
    const mockScript = join(dir, 'fake-codex-retry.mjs')
    const marker = join(dir, 'attempts')
    await writeFile(
      mockScript,
      `
import { existsSync, writeFileSync } from 'node:fs'
const marker = ${JSON.stringify(marker)}
const n = existsSync(marker) ? 2 : 1
writeFileSync(marker, String(n))
if (n === 1) {
  process.stderr.write('unexpected status 503 Service Unavailable: temporarily unavailable\\n')
  process.exit(1)
}
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
emit({ type: 'thread.started', thread_id: 'thr-retry-001' })
emit({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '重试成功' } })
emit({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 2 } })
`,
      'utf8',
    )
    const session = await Session.create(dir, {
      cwd: dir,
      model: 'gpt-5.4',
      baseURL: 'https://new.sharedchat.cc/codex',
      mode: 'guarded',
      version: '0.1.0',
    })
    const audit = await Audit.open(join(dir, 'audit.sqlite'), { logsDir: join(dir, 'logs') })
    const notices: string[] = []
    try {
      const result = await runCodexTurn(
        {
          dataDir: dir,
          cwd: dir,
          session,
          audit,
          mode: 'guarded',
          model: 'gpt-5.4',
          baseURL: 'https://new.sharedchat.cc/codex',
          apiKey: 'sk-test',
          renderer: { onNotice: (text: string) => notices.push(text) },
          commandOverride: { command: process.execPath, prefixArgs: [mockScript] },
        },
        'hi',
      )
      assert.equal(result.text, '重试成功')
      assert.ok(notices.some((text) => text.includes('自动重试一次')))
    } finally {
      audit.close()
    }
  })
})
