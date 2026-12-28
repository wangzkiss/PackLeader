import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Checkpoints } from '../src/core/checkpoint.ts'
import { Session } from '../src/core/session.ts'
import { contextWindowOf, inferContextWindow } from '../src/core/settings.ts'
import { wrapExternalTurnRunner, type ExternalTurnRunner } from '../src/llm/runner.ts'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true })
  return stdout
}

async function makeGitRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pl-fusion-'))
  await git(dir, ['init'])
  await git(dir, ['config', 'user.email', 'test@example.com'])
  await git(dir, ['config', 'user.name', 'Test'])
  await writeFile(join(dir, 'a.txt'), 'original-a\n', 'utf8')
  await writeFile(join(dir, 'b.txt'), 'original-b\n', 'utf8')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-m', 'init'])
  return dir
}

test('checkpoint: Shadow Git 树快照可无损撤销修改/新建/删除，且不污染真实 git index', async () => {
  const repo = await makeGitRepo()
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-fusion-data-'))
  try {
    const ckpt = new Checkpoints(join(dataDir, 'ckpt'))
    // 预先在真实暂存区放一个修改，验证 Shadow Git 不会动用户的真实 index
    await writeFile(join(repo, 'staged.txt'), 'user-staged\n', 'utf8')
    await git(repo, ['add', 'staged.txt'])

    const manifest = await ckpt.snapshotGitWorkspace('s-1', { turn: 1, step: 1, callId: 'ext-1', cwd: repo })
    assert.ok(manifest?.gitTree?.beforeTree)

    // 模拟外部 CLI 执行器修改 a.txt、删除 b.txt、新建 c.txt
    await writeFile(join(repo, 'a.txt'), 'modified-by-ext\n', 'utf8')
    await unlink(join(repo, 'b.txt'))
    await writeFile(join(repo, 'c.txt'), 'created-by-ext\n', 'utf8')

    const fin = await ckpt.finalizeGitWorkspace('s-1', manifest!)
    assert.deepEqual(fin.changedFiles.sort(), ['a.txt', 'b.txt', 'c.txt'])

    // 验证用户真实暂存区 staged.txt 未受影响
    const cached = (await git(repo, ['diff', '--cached', '--name-only'])).trim()
    assert.equal(cached, 'staged.txt')

    // 撤销第 1 轮：a.txt 与 b.txt 应恢复，c.txt 应被删除
    const undone = await ckpt.undo('s-1', 1)
    assert.equal(undone.conflicts.length, 0)
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'original-a\n')
    assert.equal(await readFile(join(repo, 'b.txt'), 'utf8'), 'original-b\n')
    await assert.rejects(() => readFile(join(repo, 'c.txt'), 'utf8'))
  } finally {
    await rm(repo, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('checkpoint: Shadow Git 撤销时检测到外部再次改动报冲突，force=true 强制恢复', async () => {
  const repo = await makeGitRepo()
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-fusion-conflict-'))
  try {
    const ckpt = new Checkpoints(join(dataDir, 'ckpt'))
    const manifest = await ckpt.snapshotGitWorkspace('s-2', { turn: 1, step: 1, callId: 'ext-2', cwd: repo })
    await writeFile(join(repo, 'a.txt'), 'ext-v1\n', 'utf8')
    await ckpt.finalizeGitWorkspace('s-2', manifest!)

    // 用户手工又改了一遍 a.txt
    await writeFile(join(repo, 'a.txt'), 'manual-edit\n', 'utf8')

    const r1 = await ckpt.undo('s-2', 1)
    assert.equal(r1.conflicts.length, 1)
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'manual-edit\n')

    const r2 = await ckpt.undo('s-2', 1, { force: true })
    assert.equal(r2.conflicts.length, 0)
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'original-a\n')
  } finally {
    await rm(repo, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('runner: wrapExternalTurnRunner 桥接首轮记忆、Shadow Git 快照与统一验证闭环', async () => {
  const repo = await makeGitRepo()
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-fusion-runner-'))
  try {
    const session = await Session.create(dataDir, { cwd: repo, model: 'mock', baseURL: 'agy://local', mode: 'guarded', version: '0.1.7' })
    const ckpt = new Checkpoints(join(dataDir, 'ckpt'))
    const promptsSeen: string[] = []
    const displayTextsSeen: Array<string | undefined> = []
    const verifyEvents: Array<{ phase: string; ok?: boolean; label?: string }> = []

    const fakeRaw: ExternalTurnRunner = {
      style: 'agy-cli',
      async runTurn(ctx, userText) {
        promptsSeen.push(userText)
        displayTextsSeen.push(ctx.displayText)
        const turn = ctx.session.nextTurn()
        await ctx.session.append({ kind: 'turn/start', turn })
        await ctx.session.append({ kind: 'user/message', text: ctx.displayText ?? userText })
        if (turn === 1) {
          await writeFile(join(ctx.cwd, 'a.txt'), 'updated-in-turn-1\n', 'utf8')
        }
        await ctx.session.append({ kind: 'assistant/message', text: 'done', reasoning: '', toolCalls: [], ms: 10, finish: 'stop' })
        await ctx.session.append({ kind: 'turn/end', turn, reason: 'done' })
        return { text: 'done', steps: 1, toolCalls: 0, reason: 'done' }
      },
    }

    const wrapped = wrapExternalTurnRunner(fakeRaw)
    const baseCtx = {
      dataDir,
      cwd: repo,
      session,
      audit: {} as never,
      checkpoints: ckpt,
      mode: 'guarded' as const,
      model: 'mock',
      baseURL: 'agy://local',
      apiKey: '',
      memoryContext: '项目约定：所有模块用 ESM',
      verify: { label: 'node -e "process.exit(0)"' },
      renderer: {
        onVerifyStart: (label: string) => verifyEvents.push({ phase: 'start', label }),
        onVerifyEnd: (r: { ok: boolean; label: string }) => verifyEvents.push({ phase: 'end', ok: r.ok, label: r.label }),
      },
    }

    // 第 1 轮：应注入记忆上下文 + 建 Shadow Git 快照 + 改动文件触发 verify；displayText 保持纯净原文
    await wrapped.runTurn(baseCtx, '帮我改一下 a.txt')
    assert.match(promptsSeen[0]!, /PackLeader 长期记忆与项目上下文/)
    assert.match(promptsSeen[0]!, /项目约定：所有模块用 ESM/)
    assert.equal(displayTextsSeen[0], '帮我改一下 a.txt')
    assert.equal(session.title(), '帮我改一下 a.txt')
    assert.equal(verifyEvents.length, 2)
    assert.equal(verifyEvents[1]!.ok, true)
    assert.ok(session.events.some((e) => e.kind === 'verify/end' && e.ok === true))

    // 第 2 轮（续聊且未改文件）：不重复注入记忆、不重复跑 verify
    await wrapped.runTurn(baseCtx, '谢谢')
    assert.equal(promptsSeen[1], '谢谢')
    assert.equal(verifyEvents.length, 2)

    // 撤销第 1 轮：外部执行器改动的 a.txt 恢复原状
    const undone = await ckpt.undo(session.id, 1)
    assert.equal(undone.restored.length, 1)
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'original-a\n')
  } finally {
    await rm(repo, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('runner: 外部执行器本轮已运行命令工具时，自动探测 verify 跳过重复验证', async () => {
  const repo = await makeGitRepo()
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-fusion-skip-verify-'))
  try {
    // 放一个会被 detectVerifier 命中的 package.json
    await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }), 'utf8')
    await git(repo, ['add', 'package.json'])
    await git(repo, ['commit', '-m', 'add pkg'])

    const session = await Session.create(dataDir, { cwd: repo, model: 'mock', baseURL: 'agy://local', mode: 'guarded', version: '0.1.7' })
    const ckpt = new Checkpoints(join(dataDir, 'ckpt'))
    let verifyStarted = 0

    const fakeRaw: ExternalTurnRunner = {
      style: 'agy-cli',
      async runTurn(ctx, userText) {
        const turn = ctx.session.nextTurn()
        await ctx.session.append({ kind: 'turn/start', turn })
        await ctx.session.append({ kind: 'user/message', text: userText })
        await writeFile(join(ctx.cwd, 'a.txt'), 'updated-and-tested\n', 'utf8')
        await ctx.session.append({
          kind: 'tool/call',
          turn,
          step: 1,
          call: { id: 'c1', name: 'run_command', args: { CommandLine: 'npm test' }, rawArguments: '{}' },
        })
        await ctx.session.append({ kind: 'assistant/message', text: 'done', reasoning: '', toolCalls: [], ms: 10, finish: 'stop' })
        await ctx.session.append({ kind: 'turn/end', turn, reason: 'done' })
        return { text: 'done', steps: 1, toolCalls: 1, reason: 'done' }
      },
    }

    const wrapped = wrapExternalTurnRunner(fakeRaw)
    await wrapped.runTurn(
      {
        dataDir,
        cwd: repo,
        session,
        audit: {} as never,
        checkpoints: ckpt,
        mode: 'guarded',
        model: 'mock',
        baseURL: 'agy://local',
        apiKey: '',
        verify: undefined,
        renderer: {
          onVerifyStart: () => { verifyStarted++ },
        },
      },
      '修改并自测',
    )

    assert.equal(verifyStarted, 0, '外部执行器轮内已跑过 run_command 时不应重复触发外层 autoVerify')
  } finally {
    await rm(repo, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('switch-provider: HTTP→CLI、agy→codex 中途切换时新外部线程携带历史转写，续聊不重复，/compact 能真正清空线程 ID', async () => {
  const repo = await makeGitRepo()
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-switch-provider-'))
  try {
    const session = await Session.create(dataDir, { cwd: repo, model: 'deepseek-chat', baseURL: 'https://api.deepseek.com/v1', mode: 'guarded', version: '0.1.7' })
    // 模拟此前由原生 HTTP 供应商完成的一轮，且残留了 agy 的会话 ID（codex 用不上）
    await session.append({ kind: 'turn/start', turn: 1 })
    await session.append({ kind: 'user/message', text: '请把登录模块改成 JWT' })
    await session.append({ kind: 'assistant/message', text: '已改好 auth.ts，改用 JWT 签发', reasoning: '', toolCalls: [], ms: 10, finish: 'stop' })
    await session.append({ kind: 'turn/end', turn: 1, reason: 'done' })
    session.meta = await Session.setMeta(dataDir, session.id, { agyConversationId: 'agy-old-conv' })

    const seen: string[] = []
    const fakeCodex: ExternalTurnRunner = {
      style: 'codex-cli',
      async runTurn(ctx, userText) {
        seen.push(userText)
        const turn = ctx.session.nextTurn()
        await ctx.session.append({ kind: 'turn/start', turn })
        await ctx.session.append({ kind: 'user/message', text: userText })
        await ctx.session.append({ kind: 'assistant/message', text: 'ok', reasoning: '', toolCalls: [], ms: 10, finish: 'stop' })
        await ctx.session.append({ kind: 'turn/end', turn, reason: 'done' })
        return { text: 'ok', steps: 1, toolCalls: 0, reason: 'done' }
      },
    }
    const wrapped = wrapExternalTurnRunner(fakeCodex)
    const baseCtx = {
      dataDir,
      cwd: repo,
      session,
      audit: {} as never,
      mode: 'guarded' as const,
      model: 'gpt-5.4',
      baseURL: 'codex://local',
      apiKey: '',
      verify: null,
    }
    await wrapped.runTurn(baseCtx, '再补一个刷新令牌接口')
    assert.match(seen[0]!, /此前对话记录/)
    assert.match(seen[0]!, /请把登录模块改成 JWT/)
    assert.match(seen[0]!, /已改好 auth\.ts/)
    assert.match(seen[0]!, /再补一个刷新令牌接口/)
    assert.equal(session.meta.externalStyle, 'codex-cli')

    // 同一执行器的续聊：不应再重复带历史
    await wrapped.runTurn(baseCtx, '谢谢')
    assert.equal(seen[1], '谢谢')

    // setMeta 传空串必须真正清掉线程 ID（传 undefined 是不会清的，/compact 重置依赖它）
    session.meta = await Session.setMeta(dataDir, session.id, { agyConversationId: '', codexThreadId: '' })
    assert.equal(session.meta.agyConversationId, undefined)
    assert.equal(session.meta.codexThreadId, undefined)
  } finally {
    await rm(repo, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('cli-context: 留空统一默认 200k 与 CLI /compact 后新线程携带前情摘要', async () => {
  const agyProvider = { id: 'agy', name: 'Antigravity CLI', baseURL: 'agy://local', apiKey: '', model: 'gemini-4-neon-medium' }
  assert.equal(contextWindowOf(agyProvider, 'gemini-4-neon-medium'), 200_000)
  assert.equal(contextWindowOf(agyProvider, 'gpt-5.4'), 200_000)
  assert.equal(contextWindowOf(agyProvider, 'deepseek-chat'), 200_000)
  assert.equal(
    contextWindowOf({ ...agyProvider, modelContextWindows: { 'gemini-4-neon-medium': 1_000_000 } }, 'gemini-4-neon-medium'),
    1_000_000,
  )
  assert.equal(inferContextWindow('gemini-4-neon-medium'), 1_000_000)

  const repo = await makeGitRepo()
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-cli-compact-'))
  try {
    const session = await Session.create(dataDir, { cwd: repo, model: 'gemini-4-neon-medium', baseURL: 'agy://local', mode: 'guarded', version: '0.1.7' })
    await session.append({
      kind: 'compaction/summary',
      summary: '前序对话精炼摘要：已完成用户认证重构',
      throughSeq: 1,
      coveredTurns: 3,
      beforeChars: 5000,
      afterChars: 24,
      mode: 'manual',
    })
    const seen: string[] = []
    const fakeRaw: ExternalTurnRunner = {
      style: 'agy-cli',
      async runTurn(ctx, userText) {
        seen.push(userText)
        const turn = ctx.session.nextTurn()
        await ctx.session.append({ kind: 'turn/start', turn })
        await ctx.session.append({ kind: 'user/message', text: userText })
        await ctx.session.append({ kind: 'assistant/message', text: 'ok', reasoning: '', toolCalls: [], ms: 10, finish: 'stop' })
        await ctx.session.append({ kind: 'turn/end', turn, reason: 'done' })
        return { text: 'ok', steps: 1, toolCalls: 0, reason: 'done' }
      },
    }
    const wrapped = wrapExternalTurnRunner(fakeRaw)
    await wrapped.runTurn(
      {
        dataDir,
        cwd: repo,
        session,
        audit: {} as never,
        mode: 'guarded',
        model: 'gemini-4-neon-medium',
        baseURL: 'agy://local',
        apiKey: '',
        verify: null,
      },
      '继续写单测',
    )
    assert.match(seen[0]!, /前序会话压缩摘要/)
    assert.match(seen[0]!, /已完成用户认证重构/)
    assert.match(seen[0]!, /继续写单测/)
  } finally {
    await rm(repo, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})
