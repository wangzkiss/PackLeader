/**
 * PackLeader 零依赖 Agent Eval Harness 类型定义。
 */

export type EvalCategory = 'coding' | 'retrieval' | 'compaction' | 'tool-use' | 'safety'

export interface EvalCaseMetrics {
  steps: number
  toolCalls: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  ms: number
}

export interface EvalCaseOutcome {
  passed: boolean
  detail: string
  metrics: EvalCaseMetrics
}

export interface EvalCase {
  id: string
  category: EvalCategory
  title: string
  run: (opts: { workRoot: string; dataDir: string }) => Promise<EvalCaseOutcome>
}

export interface EvalCaseResult extends EvalCaseOutcome {
  id: string
  category: EvalCategory
  title: string
}

export interface EvalCategoryStats {
  total: number
  passed: number
  passRate: number
  avgSteps: number
  avgMs: number
}

export interface EvalReport {
  version: string
  generatedAt: string
  total: number
  passed: number
  failed: number
  passRate: number
  avgSteps: number
  totalToolCalls: number
  totalPromptTokens: number
  totalCompletionTokens: number
  totalCacheReadTokens: number
  cacheHitRate: number
  totalMs: number
  byCategory: Record<EvalCategory, EvalCategoryStats>
  results: EvalCaseResult[]
}
