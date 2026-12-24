#!/usr/bin/env node
/**
 * PackLeader 零依赖 Agent 评测基准运行器（`npm run eval`）。
 *
 * 用法：
 *   node evals/runner.ts [--category coding|retrieval|compaction|tool-use|safety]
 *                        [--save-baseline <path.json>]
 *                        [--compare <baseline.json>]
 *                        [--out-md <report.md>]
 *                        [--json]
 */

import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_VERSION } from '../src/core/version.ts'
import { EVAL_CASES } from './cases.ts'
import type { EvalCase, EvalCaseResult, EvalCategory, EvalCategoryStats, EvalReport } from './types.ts'

const CATEGORIES: EvalCategory[] = ['coding', 'retrieval', 'compaction', 'tool-use', 'safety']

export async function runEvalSuite(opts: {
  category?: EvalCategory
  cases?: EvalCase[]
} = {}): Promise<EvalReport> {
  const list = (opts.cases ?? EVAL_CASES).filter((c) => !opts.category || c.category === opts.category)
  const results: EvalCaseResult[] = []

  for (const c of list) {
    const sandbox = await mkdtemp(join(tmpdir(), `pl-eval-${c.id}-`))
    const workRoot = join(sandbox, 'work')
    const dataDir = join(sandbox, 'data')
    await mkdir(workRoot, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    const t0 = Date.now()
    try {
      const outcome = await c.run({ workRoot, dataDir })
      results.push({ id: c.id, category: c.category, title: c.title, ...outcome })
    } catch (e) {
      results.push({
        id: c.id,
        category: c.category,
        title: c.title,
        passed: false,
        detail: `异常：${(e as Error).message}`,
        metrics: {
          steps: 0,
          toolCalls: 0,
          promptTokens: 0,
          completionTokens: 0,
          cacheReadTokens: 0,
          ms: Date.now() - t0,
        },
      })
    } finally {
      await rm(sandbox, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  const byCategory = {} as Record<EvalCategory, EvalCategoryStats>
  for (const cat of CATEGORIES) {
    const group = results.filter((r) => r.category === cat)
    const passed = group.filter((r) => r.passed).length
    const totalSteps = group.reduce((s, r) => s + r.metrics.steps, 0)
    const totalMs = group.reduce((s, r) => s + r.metrics.ms, 0)
    byCategory[cat] = {
      total: group.length,
      passed,
      passRate: group.length ? Math.round((passed / group.length) * 1000) / 10 : 0,
      avgSteps: group.length ? Math.round((totalSteps / group.length) * 100) / 100 : 0,
      avgMs: group.length ? Math.round(totalMs / group.length) : 0,
    }
  }

  const passed = results.filter((r) => r.passed).length
  const total = results.length
  const totalSteps = results.reduce((s, r) => s + r.metrics.steps, 0)
  const totalToolCalls = results.reduce((s, r) => s + r.metrics.toolCalls, 0)
  const totalPromptTokens = results.reduce((s, r) => s + r.metrics.promptTokens, 0)
  const totalCompletionTokens = results.reduce((s, r) => s + r.metrics.completionTokens, 0)
  const totalCacheReadTokens = results.reduce((s, r) => s + r.metrics.cacheReadTokens, 0)
  const totalMs = results.reduce((s, r) => s + r.metrics.ms, 0)

  return {
    version: APP_VERSION,
    generatedAt: new Date().toISOString(),
    total,
    passed,
    failed: total - passed,
    passRate: total ? Math.round((passed / total) * 1000) / 10 : 0,
    avgSteps: total ? Math.round((totalSteps / total) * 100) / 100 : 0,
    totalToolCalls,
    totalPromptTokens,
    totalCompletionTokens,
    totalCacheReadTokens,
    cacheHitRate: totalPromptTokens ? Math.round((totalCacheReadTokens / totalPromptTokens) * 1000) / 10 : 0,
    totalMs,
    byCategory,
    results,
  }
}

export function renderEvalMarkdown(report: EvalReport, baseline?: EvalReport | null): string {
  const lines: string[] = [
    `# PackLeader Agent 评测基准报告`,
    '',
    `- **版本**：v${report.version}`,
    `- **时间**：${report.generatedAt}`,
    `- **总通过率**：**${report.passed}/${report.total} (${report.passRate}%)**` +
      (baseline ? `（基线 ${baseline.passRate}%，变化 ${(report.passRate - baseline.passRate >= 0 ? '+' : '') + (report.passRate - baseline.passRate).toFixed(1)}%）` : ''),
    `- **平均步数**：${report.avgSteps} · **工具调用总计**：${report.totalToolCalls} · **总耗时**：${report.totalMs}ms`,
    `- **Token 统计**：prompt ${report.totalPromptTokens} / completion ${report.totalCompletionTokens} / cache_read ${report.totalCacheReadTokens}（命中率 ${report.cacheHitRate}%）`,
    '',
    '## 分维度汇总',
    '',
    '| 维度 | 通过 / 总数 | 通过率 | 平均步数 | 平均耗时 (ms) |',
    '|---|---:|---:|---:|---:|',
  ]
  for (const cat of CATEGORIES) {
    const s = report.byCategory[cat]
    if (!s || s.total === 0) continue
    lines.push(`| ${cat} | ${s.passed}/${s.total} | ${s.passRate}% | ${s.avgSteps} | ${s.avgMs} |`)
  }
  lines.push('', '## 用例明细', '', '| 状态 | ID | 维度 | 标题 | 步数 | 工具 | 耗时(ms) | 详情 |', '|---|---|---|---|---:|---:|---:|---|')
  for (const r of report.results) {
    lines.push(
      `| ${r.passed ? 'PASS' : 'FAIL'} | \`${r.id}\` | ${r.category} | ${r.title} | ${r.metrics.steps} | ${r.metrics.toolCalls} | ${r.metrics.ms} | ${r.detail.replace(/\|/g, '/')} |`,
    )
  }
  return `${lines.join('\n')}\n`
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const flag = (name: string): string | undefined => {
    const idx = args.indexOf(`--${name}`)
    return idx >= 0 && args[idx + 1] && !args[idx + 1]!.startsWith('--') ? args[idx + 1] : undefined
  }
  const category = flag('category') as EvalCategory | undefined
  const saveBaseline = flag('save-baseline')
  const comparePath = flag('compare')
  const outMd = flag('out-md')
  const asJson = args.includes('--json')

  const report = await runEvalSuite({ category })
  let baseline: EvalReport | null = null
  if (comparePath) {
    baseline = JSON.parse(await readFile(resolve(comparePath), 'utf8')) as EvalReport
  }
  if (saveBaseline) {
    const p = resolve(saveBaseline)
    await mkdir(dirname(p), { recursive: true })
    await writeFile(p, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }
  if (outMd) {
    const p = resolve(outMd)
    await mkdir(dirname(p), { recursive: true })
    await writeFile(p, renderEvalMarkdown(report, baseline), 'utf8')
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(renderEvalMarkdown(report, baseline))
  }
  if (report.failed > 0) process.exitCode = 1
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntry) {
  main().catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
}
