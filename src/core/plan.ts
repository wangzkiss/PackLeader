/**
 * Plan Mode 计划持久化管理：
 * 将结构化执行计划落盘到 `<dataDir>/plans/<sessionId>.json` 与 `.md`，
 * 供前端展示审阅卡片及用户批准后自动切换至执行模式并同步 Todo。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface PlanRecord {
  sessionId: string
  title: string
  goal: string
  files: string[]
  steps: string[]
  risks?: string[]
  verification?: string
  status: 'draft' | 'approved'
  updatedAt: number
}

export function formatPlanMarkdown(plan: PlanRecord): string {
  const lines: string[] = [
    `# ${plan.title}`,
    '',
    `## 目标`,
    plan.goal,
    '',
    `## 涉及文件`,
    ...(plan.files.length ? plan.files.map((f) => `- \`${f}\``) : ['- （待定）']),
    '',
    `## 执行步骤`,
    ...plan.steps.map((s, i) => `${i + 1}. [ ] ${s}`),
  ]
  if (plan.risks?.length) {
    lines.push('', '## 风险与回滚', ...plan.risks.map((r) => `- ${r}`))
  }
  if (plan.verification?.trim()) {
    lines.push('', '## 验证方案', plan.verification.trim())
  }
  return `${lines.join('\n')}\n`
}

export async function savePlan(
  dataDir: string,
  plan: Omit<PlanRecord, 'updatedAt' | 'status'> & { status?: 'draft' | 'approved' },
): Promise<{ plan: PlanRecord; mdPath: string; jsonPath: string }> {
  const dir = join(dataDir, 'plans')
  await mkdir(dir, { recursive: true })
  const rec: PlanRecord = {
    ...plan,
    status: plan.status ?? 'draft',
    updatedAt: Date.now(),
  }
  const safeId = plan.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'default'
  const jsonPath = join(dir, `${safeId}.json`)
  const mdPath = join(dir, `${safeId}.md`)
  await writeFile(jsonPath, `${JSON.stringify(rec, null, 2)}\n`, 'utf8')
  await writeFile(mdPath, formatPlanMarkdown(rec), 'utf8')
  return { plan: rec, mdPath, jsonPath }
}

export async function loadPlan(dataDir: string, sessionId: string): Promise<PlanRecord | null> {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'default'
  const jsonPath = join(dataDir, 'plans', `${safeId}.json`)
  try {
    return JSON.parse(await readFile(jsonPath, 'utf8')) as PlanRecord
  } catch {
    return null
  }
}
