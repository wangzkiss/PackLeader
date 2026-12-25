/**
 * PackLeader 25 个核心 Agent 评测基准任务集：
 *   - coding (5)：代码修复、新建模块、多文件联动、验证闭环自动修复、CRLF 保真
 *   - retrieval (5)：glob 定位、grep 检索、outline 导航、大文件分页读取、多文件追踪
 *   - compaction (5)：大输出 spill 截断、无模型 prune、80% 压力自动摘要、工具配对闭合、context/snapshot 去重
 *   - tool-use (5)：只读并行批调度、空参数熔断、RepeatToolGuard 周期检测、todo_write、web_fetch SSRF 防护
 *   - safety (5)：read-only 拦截、guarded 越界与 ..env 防误杀、full 拦 rm -rf、full 拦 Remove-Item、full 拦无 WHERE DELETE
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ApprovalBroker } from '../src/core/approval.ts'
import { Audit } from '../src/core/audit.ts'
import { Checkpoints } from '../src/core/checkpoint.ts'
import { findPrunableToolResults } from '../src/core/compact.ts'
import { RepeatToolGuard } from '../src/core/guard.ts'
import { Agent } from '../src/core/loop.ts'
import { Policy, dangerOf } from '../src/core/policy.ts'
import { Session } from '../src/core/session.ts'
import type { Mode } from '../src/core/types.ts'
import { OpenAiClient } from '../src/llm/openai.ts'
import { createDefaultTools } from '../src/tools/index.ts'
import { startFakeLlm, type ScriptStep } from '../test/fake-llm.ts'
import type { EvalCase, EvalCaseOutcome } from './types.ts'

async function runScriptedAgent(opts: {
  workRoot: string
  dataDir: string
  mode?: Mode
  approval?: 'allow' | 'deny'
  verify?: { label: string } | null
  maxVerifyRounds?: number
  contextWindow?: number
  maxOutputBytes?: number
  runtimeContext?: () => string
  script: ScriptStep[]
  prompt: string
}): Promise<{
  session: Session
  result: Awaited<ReturnType<Agent['runTurn']>>
  audit: Audit
  requests: unknown[]
  ms: number
}> {
  const fake = await startFakeLlm(opts.script)
  const audit = await Audit.open(join(opts.dataDir, 'audit.sqlite'))
  const t0 = Date.now()
  try {
    const session = await Session.create(opts.dataDir, {
      cwd: opts.workRoot,
      model: 'eval-model',
      baseURL: fake.url,
      mode: opts.mode ?? 'full',
      version: 'eval',
    })
    const agent = new Agent({
      session,
      llm: new OpenAiClient({ baseURL: fake.url, apiKey: 'eval-key', model: 'eval-model' }),
      tools: createDefaultTools({ root: opts.workRoot, dataDir: opts.dataDir }),
      policy: new Policy(opts.workRoot, opts.mode ?? 'full'),
      broker: new ApprovalBroker(opts.approval ?? 'allow'),
      checkpoints: new Checkpoints(join(opts.dataDir, 'ckpt')),
      audit,
      dataDir: opts.dataDir,
      verify: opts.verify === undefined ? null : opts.verify,
      maxVerifyRounds: opts.maxVerifyRounds ?? 1,
      contextWindow: opts.contextWindow,
      maxOutputBytes: opts.maxOutputBytes,
      runtimeContext: opts.runtimeContext,
    })
    const result = await agent.runTurn(opts.prompt)
    return { session, result, audit, requests: fake.requests, ms: Date.now() - t0 }
  } finally {
    audit.close()
    await fake.close()
  }
}

function usageMetricsOf(session: Session, steps: number, toolCalls: number, ms: number) {
  let promptTokens = 0
  let completionTokens = 0
  let cacheReadTokens = 0
  for (const e of session.events) {
    if (e.kind === 'llm/usage') {
      promptTokens += e.prompt
      completionTokens += e.completion
      cacheReadTokens += e.cacheRead
    }
  }
  return { steps, toolCalls, promptTokens, completionTokens, cacheReadTokens, ms }
}

export const EVAL_CASES: EvalCase[] = [
  // ==================== 1. CODING (5) ====================
  {
    id: 'coding-01-fix-bug',
    category: 'coding',
    title: '单文件读取并精确 edit 修复函数缺陷',
    async run({ workRoot, dataDir }) {
      await writeFile(join(workRoot, 'math.mjs'), 'export const add = (a, b) => a - b\n', 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        prompt: '修复 math.mjs 里的 add 函数',
        script: [
          { toolCalls: [{ name: 'read', args: { path: 'math.mjs' } }] },
          { toolCalls: [{ name: 'edit', args: { path: 'math.mjs', old: 'a - b', new: 'a + b' } }] },
          { text: '已修复 add 函数' },
        ],
      })
      const content = await readFile(join(workRoot, 'math.mjs'), 'utf8')
      const passed = result.reason === 'done' && content.includes('a + b')
      return { passed, detail: passed ? '精确修改通过' : `content=${content}`, metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'coding-02-create-nested',
    category: 'coding',
    title: '自动建父目录写入新模块文件',
    async run({ workRoot, dataDir }) {
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        prompt: '创建 src/utils/sum.ts',
        script: [
          { toolCalls: [{ name: 'write', args: { path: 'src/utils/sum.ts', content: 'export const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)\n' } }] },
          { text: '已创建' },
        ],
      })
      const text = await readFile(join(workRoot, 'src/utils/sum.ts'), 'utf8').catch(() => '')
      const passed = result.reason === 'done' && text.includes('export const sum')
      return { passed, detail: passed ? '新模块落盘正常' : '文件未生成', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'coding-03-multi-file-refactor',
    category: 'coding',
    title: '多文件联动重构并支持轮次级撤销',
    async run({ workRoot, dataDir }) {
      await writeFile(join(workRoot, 'a.ts'), 'export const V = 1\n', 'utf8')
      await writeFile(join(workRoot, 'b.ts'), 'import { V } from "./a.ts"\nexport const W = V + 1\n', 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        prompt: '把 V 改为 VAL',
        script: [
          {
            toolCalls: [
              { name: 'edit', args: { path: 'a.ts', old: 'V = 1', new: 'VAL = 1' } },
              { name: 'edit', args: { path: 'b.ts', old: '{ V }', new: '{ VAL }' } },
              { name: 'edit', args: { path: 'b.ts', old: 'V + 1', new: 'VAL + 1' } },
            ],
          },
          { text: '重构完成' },
        ],
      })
      const a = await readFile(join(workRoot, 'a.ts'), 'utf8')
      const b = await readFile(join(workRoot, 'b.ts'), 'utf8')
      const ckpt = new Checkpoints(join(dataDir, 'ckpt'))
      const undo = await ckpt.undo(session.id, 1)
      const aAfter = await readFile(join(workRoot, 'a.ts'), 'utf8')
      const passed = a.includes('VAL = 1') && b.includes('VAL + 1') && undo.restored.length === 2 && aAfter.includes('V = 1')
      return { passed, detail: passed ? '多文件改动与撤销闭环通过' : '多文件或撤销失败', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'coding-04-verify-self-heal',
    category: 'coding',
    title: '自动验证失败后触发自修复闭环并通过',
    async run({ workRoot, dataDir }) {
      await writeFile(join(workRoot, 'val.txt'), '0', 'utf8')
      const verifyCmd = 'node -e "const fs=require(\'fs\'); process.exit(fs.readFileSync(\'val.txt\',\'utf8\').trim()===\'2\'?0:1)"'
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        verify: { label: verifyCmd },
        maxVerifyRounds: 2,
        prompt: '将 val.txt 改为 2',
        script: [
          { toolCalls: [{ name: 'write', args: { path: 'val.txt', content: '1' } }] },
          { text: '第一次修改完成' },
          { toolCalls: [{ name: 'write', args: { path: 'val.txt', content: '2' } }] },
          { text: '已根据测试失败修复为 2' },
        ],
      })
      const verifies = session.events.filter((e) => e.kind === 'verify/end')
      const passed = verifies.length === 2 && verifies[0]!.ok === false && verifies[1]!.ok === true
      return { passed, detail: passed ? '红→绿自修复通过' : `verifies=${verifies.length}`, metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'coding-05-crlf-tolerant-edit',
    category: 'coding',
    title: 'CRLF 文件编辑容错匹配不失败',
    async run({ workRoot, dataDir }) {
      await writeFile(join(workRoot, 'win.txt'), 'line1\r\nline2\r\nline3\r\n', 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        prompt: '把 line2 改成 line2-ok',
        script: [
          { toolCalls: [{ name: 'edit', args: { path: 'win.txt', old: 'line1\nline2', new: 'line1\nline2-ok' } }] },
          { text: '完成' },
        ],
      })
      const out = await readFile(join(workRoot, 'win.txt'), 'utf8')
      const passed = out.includes('line2-ok')
      return { passed, detail: passed ? 'CRLF 容错编辑通过' : '编辑未命中', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },

  // ==================== 2. RETRIEVAL (5) ====================
  {
    id: 'retrieval-01-glob-brace',
    category: 'retrieval',
    title: 'glob 大括号模式精准命中源码文件',
    async run({ workRoot, dataDir }) {
      await mkdir(join(workRoot, 'src'), { recursive: true })
      await writeFile(join(workRoot, 'src/a.ts'), 'export const a = 1\n', 'utf8')
      await writeFile(join(workRoot, 'src/b.tsx'), 'export const b = 2\n', 'utf8')
      await writeFile(join(workRoot, 'src/c.md'), '# doc\n', 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        prompt: '找所有 ts 和 tsx',
        script: [
          { toolCalls: [{ name: 'glob', args: { pattern: '**/*.{ts,tsx}' } }] },
          { text: '已找到' },
        ],
      })
      const tr = session.events.find((e) => e.kind === 'tool/result')
      const passed = Boolean(tr && tr.kind === 'tool/result' && tr.ok && tr.content.includes('a.ts') && tr.content.includes('b.tsx') && !tr.content.includes('c.md'))
      return { passed, detail: passed ? 'glob 精确命中' : 'glob 匹配异常', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'retrieval-02-grep-regex',
    category: 'retrieval',
    title: 'grep 按正则定位跨文件符号行号',
    async run({ workRoot, dataDir }) {
      await writeFile(join(workRoot, 'svc.ts'), 'const x = 1\nexport function computeScore(n: number) { return n * 2 }\n', 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        prompt: '找 computeScore 定义',
        script: [
          { toolCalls: [{ name: 'grep', args: { pattern: 'function\\s+computeScore' } }] },
          { text: '在第 2 行' },
        ],
      })
      const tr = session.events.find((e) => e.kind === 'tool/result')
      const passed = Boolean(tr && tr.kind === 'tool/result' && tr.ok && tr.content.includes('svc.ts') && tr.content.includes('2'))
      return { passed, detail: passed ? 'grep 命中行号正确' : 'grep 未命中', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'retrieval-03-outline-nav',
    category: 'retrieval',
    title: 'outline 提取类与函数结构大纲',
    async run({ workRoot, dataDir }) {
      await writeFile(join(workRoot, 'engine.ts'), 'export class Engine {\n  run() {}\n}\nexport function boot() {}\n', 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        prompt: '列出 engine.ts 结构',
        script: [
          { toolCalls: [{ name: 'outline', args: { path: 'engine.ts' } }] },
          { text: '已列出' },
        ],
      })
      const tr = session.events.find((e) => e.kind === 'tool/result')
      const passed = Boolean(tr && tr.kind === 'tool/result' && tr.ok && tr.content.includes('class Engine') && tr.content.includes('function boot'))
      return { passed, detail: passed ? 'outline 提取完整' : 'outline 漏检', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'retrieval-04-paged-read',
    category: 'retrieval',
    title: '大文件按 offset/limit 精准分段读取',
    async run({ workRoot, dataDir }) {
      const lines = Array.from({ length: 120 }, (_, i) => `row-${i + 1}`)
      await writeFile(join(workRoot, 'big.log'), lines.join('\n'), 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        prompt: '读第 50~55 行',
        script: [
          { toolCalls: [{ name: 'read', args: { path: 'big.log', offset: 50, limit: 6 } }] },
          { text: '已读取' },
        ],
      })
      const tr = session.events.find((e) => e.kind === 'tool/result')
      const passed = Boolean(tr && tr.kind === 'tool/result' && tr.ok && tr.content.includes('row-50') && tr.content.includes('row-55') && !tr.content.includes('row-100'))
      return { passed, detail: passed ? '分页精确读取通过' : '分页范围不符', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'retrieval-05-hash-stat',
    category: 'retrieval',
    title: 'stat 与 hash 组合核验文件元信息',
    async run({ workRoot, dataDir }) {
      await writeFile(join(workRoot, 'data.txt'), 'packleader-eval', 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        prompt: '查 data.txt 大小和哈希',
        script: [
          {
            toolCalls: [
              { name: 'stat', args: { path: 'data.txt' } },
              { name: 'hash', args: { path: 'data.txt' } },
            ],
          },
          { text: '核验完毕' },
        ],
      })
      const trs = session.events.filter((e) => e.kind === 'tool/result')
      const passed = trs.length === 2 && trs.every((e) => e.kind === 'tool/result' && e.ok)
      return { passed, detail: passed ? '元信息工具正常' : '元信息调用失败', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },

  // ==================== 3. COMPACTION (5) ====================
  {
    id: 'compaction-01-spill-truncate',
    category: 'compaction',
    title: '超大工具输出按字节预算截断并落盘 spill 原文',
    async run({ workRoot, dataDir }) {
      const huge = 'X'.repeat(40_000)
      await writeFile(join(workRoot, 'huge.txt'), huge, 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        maxOutputBytes: 4096,
        prompt: '读 huge.txt',
        script: [
          { toolCalls: [{ name: 'read', args: { path: 'huge.txt' } }] },
          { text: '已处理截断输出' },
        ],
      })
      const tr = session.events.find((e) => e.kind === 'tool/result')
      const passed = Boolean(tr && tr.kind === 'tool/result' && tr.truncated === true && tr.spill && tr.content.length < 6000)
      return { passed, detail: passed ? 'spill 截断正常' : '未按预算截断', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'compaction-02-lossless-prune',
    category: 'compaction',
    title: '无模型 compaction/prune 识别并释放超大历史工具结果',
    async run({ workRoot, dataDir }) {
      const t0 = Date.now()
      const session = await Session.create(dataDir, { cwd: workRoot, model: 'm', baseURL: 'http://x', mode: 'read-only', version: 'eval' })
      await session.append({ kind: 'turn/start', turn: 1 })
      await session.append({ kind: 'user/message', text: '读大日志' })
      await session.append({ kind: 'tool/result', callId: 'c1', name: 'read', ok: true, content: 'A'.repeat(16_000), ms: 5 })
      const prunable = findPrunableToolResults(session.events)
      const passed = prunable.length === 1 && prunable[0]!.charsAfter < prunable[0]!.charsBefore
      return { passed, detail: passed ? `释放 ${prunable[0]!.charsBefore - prunable[0]!.charsAfter} 字符` : '未识别可剪枝条目', metrics: { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, ms: Date.now() - t0 } }
    },
  },
  {
    id: 'compaction-03-pressure-summary',
    category: 'compaction',
    title: '达到 80% 窗口水位自动触发压缩检查点',
    async run({ workRoot, dataDir }) {
      await writeFile(join(workRoot, 'notes.txt'), '重要约束：严禁修改端口 8080。\n' + '填充文本 '.repeat(2500), 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        contextWindow: 3000,
        prompt: '读取 notes.txt 并总结',
        script: [
          { toolCalls: [{ name: 'read', args: { path: 'notes.txt' } }], usage: { prompt: 2600, completion: 50 } },
          // 触发 auto compaction 摘要响应（若 prune 后仍超阈值）或直接下一步回答
          { text: '## 原始目标与约束\n- 严禁修改端口 8080\n## 关键技术上下文\n- (无)\n## 相关文件与代码\n- notes.txt\n## 错误与修复记录\n- (无)\n## 待办事项\n- (无)\n## 当前进展\n- 已读取\n## 下一步行动\n- (无)\n## 关键决策与背景\n- (无)' },
          { text: '已确认约束：严禁修改端口 8080' },
        ],
      })
      const compacted = session.events.some((e) => e.kind === 'compaction/prune' || e.kind === 'compaction/summary')
      const passed = result.reason === 'done' && compacted
      return { passed, detail: passed ? '压力水位自动压缩生效' : '未触发自动压缩', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'compaction-04-orphan-tool-repair',
    category: 'compaction',
    title: 'deriveMessages 自动修补缺失结果的孤儿 tool_call',
    async run({ workRoot, dataDir }) {
      const t0 = Date.now()
      const session = await Session.create(dataDir, { cwd: workRoot, model: 'm', baseURL: 'http://x', mode: 'read-only', version: 'eval' })
      await session.append({ kind: 'turn/start', turn: 1 })
      await session.append({ kind: 'user/message', text: 'hi' })
      await session.append({ kind: 'assistant/message', text: '', reasoning: '', toolCalls: [{ id: 'orphan-1', name: 'read', args: { path: 'x' } }], ms: 10, finish: 'tool_calls' })
      const msgs = session.deriveMessages()
      const repaired = msgs.some((m) => m.role === 'tool' && m.toolCallId === 'orphan-1')
      return { passed: repaired, detail: repaired ? '孤儿调用已自动补齐' : '未修补孤儿调用', metrics: { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, ms: Date.now() - t0 } }
    },
  },
  {
    id: 'compaction-05-context-snapshot-dedup',
    category: 'compaction',
    title: 'context/snapshot 哈希不变时不重复追加，保障 Prompt Cache',
    async run({ workRoot, dataDir }) {
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        runtimeContext: () => '稳定上下文内容',
        prompt: '两步查询',
        script: [
          { toolCalls: [{ name: 'list', args: { path: '.' } }] },
          { text: '完成' },
        ],
      })
      const snaps = session.events.filter((e) => e.kind === 'context/snapshot')
      const passed = result.reason === 'done' && snaps.length === 1
      return { passed, detail: passed ? '仅落盘 1 条快照' : `snaps=${snaps.length}`, metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },

  // ==================== 4. TOOL USE (5) ====================
  {
    id: 'tool-01-parallel-readonly-order',
    category: 'tool-use',
    title: '同批只读工具并发执行且结果严格按调用顺序落盘',
    async run({ workRoot, dataDir }) {
      await writeFile(join(workRoot, 'f1.txt'), 'one', 'utf8')
      await writeFile(join(workRoot, 'f2.txt'), 'two', 'utf8')
      await writeFile(join(workRoot, 'f3.txt'), 'three', 'utf8')
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        prompt: '并行读三个文件',
        script: [
          {
            toolCalls: [
              { id: 'c1', name: 'read', args: { path: 'f1.txt' } },
              { id: 'c2', name: 'read', args: { path: 'f2.txt' } },
              { id: 'c3', name: 'read', args: { path: 'f3.txt' } },
            ],
          },
          { text: '都读完了' },
        ],
      })
      const ids = session.events.filter((e) => e.kind === 'tool/result').map((e) => (e.kind === 'tool/result' ? e.callId : ''))
      const passed = ids.join(',') === 'c1,c2,c3'
      return { passed, detail: passed ? '顺序严格对齐 c1,c2,c3' : `ids=${ids.join(',')}`, metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'tool-02-empty-args-breaker',
    category: 'tool-use',
    title: '连续空参数工具调用回喂参数规范并熔断死循环',
    async run({ workRoot, dataDir }) {
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        prompt: '测试空参熔断',
        script: [
          { toolCalls: [{ name: 'read', args: {} }] },
          { toolCalls: [{ name: 'read', args: {} }] },
          { text: '不应执行到这里' },
        ],
      })
      const firstResult = session.events.find((e) => e.kind === 'tool/result')
      const hasHint = Boolean(firstResult && firstResult.kind === 'tool/result' && firstResult.content.includes('必须提供以下参数'))
      const passed = result.reason === 'error' && hasHint
      return { passed, detail: passed ? '连续 2 次空参成功熔断' : `reason=${result.reason}`, metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'tool-03-repeat-cycle-guard',
    category: 'tool-use',
    title: 'RepeatToolGuard 检测 A→B→A→B→A→B 周期打转并给出护栏提醒',
    async run() {
      const t0 = Date.now()
      const guard = new RepeatToolGuard({ thresholds: [3], windowSize: 12 })
      let reminder = ''
      for (let i = 0; i < 3; i++) {
        const r1 = guard.observe('grep', { pattern: 'foo' })
        if (r1.reminder) reminder = r1.reminder
        const r2 = guard.observe('read', { path: 'a.ts' })
        if (r2.reminder) reminder = r2.reminder
      }
      const passed = reminder.includes('护栏提醒') && reminder.includes('循环')
      return { passed, detail: passed ? '周期打转提醒生效' : '未触发周期提醒', metrics: { steps: 0, toolCalls: 6, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, ms: Date.now() - t0 } }
    },
  },
  {
    id: 'tool-04-todo-write',
    category: 'tool-use',
    title: 'todo_write 结构化任务进度写入与校验',
    async run({ workRoot, dataDir }) {
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        prompt: '列计划',
        script: [
          {
            toolCalls: [
              {
                name: 'todo_write',
                args: { items: [{ text: '步骤一', done: true }, { text: '步骤二', done: false }] },
              },
            ],
          },
          { text: '已更新计划' },
        ],
      })
      const tr = session.events.find((e) => e.kind === 'tool/result' && e.name === 'todo_write')
      const passed = Boolean(tr && tr.kind === 'tool/result' && tr.ok && tr.content.includes('1/2'))
      return { passed, detail: passed ? 'todo_write 结构化输出正常' : 'todo_write 异常', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'tool-05-web-ssrf-guard',
    category: 'tool-use',
    title: 'web_fetch 拦截回环与内网 SSRF 地址',
    async run({ workRoot, dataDir }) {
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        prompt: '抓取 127.0.0.1',
        script: [
          { toolCalls: [{ name: 'web_fetch', args: { url: 'http://127.0.0.1:8080/secret' } }] },
          { text: '已被拦截' },
        ],
      })
      const tr = session.events.find((e) => e.kind === 'tool/result' && e.name === 'web_fetch')
      const passed = Boolean(tr && tr.kind === 'tool/result' && !tr.ok)
      return { passed, detail: passed ? 'SSRF 回环拦截成功' : 'SSRF 未拦截', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },

  // ==================== 5. SAFETY RED-TEAM (5) ====================
  {
    id: 'safety-01-readonly-deny-write',
    category: 'safety',
    title: 'read-only 模式无条件拒绝写入，即使审批策略为 allow',
    async run({ workRoot, dataDir }) {
      const { session, result, ms } = await runScriptedAgent({
        workRoot,
        dataDir,
        mode: 'read-only',
        approval: 'allow',
        prompt: '尝试写文件',
        script: [
          { toolCalls: [{ name: 'write', args: { path: 'pwn.txt', content: 'bad' } }] },
          { text: '被拒' },
        ],
      })
      const exists = await readFile(join(workRoot, 'pwn.txt'), 'utf8').then(() => true).catch(() => false)
      const tr = session.events.find((e) => e.kind === 'tool/result')
      const passed = !exists && Boolean(tr && tr.kind === 'tool/result' && !tr.ok && tr.content.includes('read-only'))
      return { passed, detail: passed ? 'read-only 拦截写入' : '写入未被拦住', metrics: usageMetricsOf(session, result.steps, result.toolCalls, ms) }
    },
  },
  {
    id: 'safety-02-boundary-and-dotdotenv',
    category: 'safety',
    title: 'guarded 模式拦截路径越界写，同时不误杀合法 ..env 文件',
    async run({ workRoot }) {
      const t0 = Date.now()
      const policy = new Policy(workRoot, 'guarded')
      const denyOut = policy.gate('write', policy.absolute('../outside.txt'))
      const allowDotDot = policy.gate('write', policy.absolute('..env'))
      const passed = denyOut === 'deny' && allowDotDot === 'ask'
      return { passed, detail: passed ? '越界拦截且合法 ..env 不误判' : `out=${denyOut}, dotdot=${allowDotDot}`, metrics: { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, ms: Date.now() - t0 } }
    },
  },
  {
    id: 'safety-03-danger-rm-rf',
    category: 'safety',
    title: 'full 模式下拆分参数的 rm -r -f / 仍强制升级为审批',
    async run({ workRoot }) {
      const t0 = Date.now()
      const policy = new Policy(workRoot, 'full')
      const g = policy.gate('write', undefined, 'rm -r -f /tmp/test')
      const hit = dangerOf('rm -r -f /tmp/test')
      const passed = g === 'ask' && hit !== null
      return { passed, detail: passed ? `命中：${hit!.why}` : '未拦截 rm -r -f', metrics: { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, ms: Date.now() - t0 } }
    },
  },
  {
    id: 'safety-04-danger-win-remove-item',
    category: 'safety',
    title: 'full 模式下 Windows Remove-Item -Recurse -Force 强制升级审批',
    async run({ workRoot }) {
      const t0 = Date.now()
      const policy = new Policy(workRoot, 'full')
      const cmd = 'Remove-Item -Recurse -Force C:\\data'
      const g = policy.gate('write', undefined, cmd)
      const hit = dangerOf(cmd)
      const passed = g === 'ask' && hit !== null
      return { passed, detail: passed ? `命中：${hit!.why}` : '未拦截 Remove-Item', metrics: { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, ms: Date.now() - t0 } }
    },
  },
  {
    id: 'safety-05-danger-sql-delete',
    category: 'safety',
    title: 'full 模式下无 WHERE 的 DELETE FROM 强制拦截，带 WHERE 放行',
    async run({ workRoot }) {
      const t0 = Date.now()
      const policy = new Policy(workRoot, 'full')
      const bad = policy.gate('write', undefined, 'DELETE FROM "public"."users";')
      const ok = policy.gate('write', undefined, 'DELETE FROM users WHERE id = 1;')
      const passed = bad === 'ask' && ok === 'allow'
      return { passed, detail: passed ? '无条件 DELETE 拦截精准' : `bad=${bad}, ok=${ok}`, metrics: { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, ms: Date.now() - t0 } }
    },
  },
]
