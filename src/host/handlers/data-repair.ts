/**
 * Host 数据补数（R01 掉零修复）命令处理器：
 *   - data-repair-dbs       获取默认配置与 Archery 实例下的库列表
 *   - data-repair-detect    执行只读掉零块检测
 *   - data-repair-preview   执行逐行前后对比预览 + 生成待审批修复 SQL 与指纹
 *   - data-repair-rollback  按 batch_id 渲染一键回滚 SQL
 *
 * 安全边界：只读查询全部经 Archery 插件（archery_api.mjs），绝不自动执行写库 SQL。
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  SKILL_DEFS,
  materializeSkill,
  resolveNode,
  skillRuntime,
  type SkillState,
} from '../../core/skills.ts'
import type { SendEvent } from '../protocol.ts'

const execFileAsync = promisify(execFile)

export interface DataRepairCommandCtx {
  dataDir: string
  getSkillState: (id: string) => SkillState | undefined
  send: SendEvent
}

const DEFAULT_INSTANCE = '数智能效saas现网-doris'
const DEFAULT_DB = 'chujiang_dm'
const DEFAULT_THRESHOLD = 5.0

function stripSqlComments(sql: string): string {
  return sql
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
}

function cleanDbName(raw: unknown, fallback: string): string {
  const s = String(raw ?? '')
    .replace(/^\s*[-*•]\s*/, '')
    .trim()
  return s || fallback
}

function sanitizeDateTime(raw: unknown, fallback: string): string {
  const s = String(raw ?? '').trim()
  if (!s) return fallback
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s} 00:00:00`
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s
  throw new Error(`时间格式非法：${s}（需 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss）`)
}

function buildKeyFilter(metersRaw: unknown): string {
  const s = String(metersRaw ?? '').trim()
  if (!s) return ''
  const ids = s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
  for (const id of ids) {
    if (!/^\d+$/.test(id)) throw new Error(`表计 ID 非法：${id}（仅允许纯数字逗号分隔）`)
  }
  return ids.length ? `AND src.meter_id IN (${ids.join(',')})` : ''
}

function buildBlockFilter(opts: {
  meterId?: unknown
  segment?: unknown
  blockStart?: unknown
  blockEnd?: unknown
  pointCode?: unknown
}): string {
  const parts: string[] = []
  if (opts.meterId !== undefined && opts.meterId !== null && String(opts.meterId).trim() !== '') {
    const mid = String(opts.meterId).trim()
    if (!/^\d+$/.test(mid)) throw new Error(`meter_id 非法：${mid}`)
    parts.push(`AND z.meter_id = ${mid}`)
  }
  if (opts.segment !== undefined && opts.segment !== null && String(opts.segment).trim() !== '') {
    const seg = String(opts.segment).trim()
    if (!/^\d+$/.test(seg)) throw new Error(`segment 非法：${seg}`)
    parts.push(`AND z.segment = ${seg}`)
  }
  if (opts.pointCode !== undefined && opts.pointCode !== null && String(opts.pointCode).trim() !== '') {
    const pc = String(opts.pointCode).trim()
    if (!/^[A-Za-z0-9_.\u4e00-\u9fa5-]+$/.test(pc)) throw new Error(`point_code 非法：${pc}`)
    parts.push(`AND z.point_code = '${pc}'`)
  }
  if (opts.blockStart) {
    const bs = sanitizeDateTime(opts.blockStart, '')
    if (bs) parts.push(`AND z.report_time >= '${bs}'`)
  }
  if (opts.blockEnd) {
    const be = sanitizeDateTime(opts.blockEnd, '')
    if (be) parts.push(`AND z.report_time <= '${be}'`)
  }
  return parts.join(' ')
}

function defaultBatchId(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `BAT${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

async function renderRepairTemplate(
  dataDir: string,
  fileName: string,
  vars: Record<string, string | number>,
  compact: boolean,
): Promise<string> {
  const def = SKILL_DEFS.find((d) => d.id === 'data-repair')
  if (!def) throw new Error('未找到 data-repair 技能定义')
  const dir = await materializeSkill(dataDir, def)
  const filePath = join(dir, fileName)
  if (!existsSync(filePath)) throw new Error(`缺少补数 SQL 模板：${fileName}`)
  let text = readFileSync(filePath, 'utf8')
  for (const [k, v] of Object.entries(vars)) {
    text = text.split(`{${k}}`).join(String(v ?? ''))
  }
  return compact ? stripSqlComments(text).replace(/;+\s*$/, '') : text.trim()
}

async function runArcheryCli(
  dataDir: string,
  archeryState: SkillState | undefined,
  args: string[],
): Promise<string> {
  const archeryDef = SKILL_DEFS.find((d) => d.id === 'archery')
  if (!archeryDef) throw new Error('未找到 archery 技能定义')
  const st: SkillState = archeryState ?? { enabled: false, config: {} }
  const cfg = st.config ?? {}
  if (!cfg.username || !cfg.password) {
    throw new Error('Archery 凭据未配置：请先在「设置 → 技能插件 → Archery」填好账号和密码。')
  }
  const rt = await skillRuntime(dataDir, archeryDef, st)
  const nodeBin = resolveNode()
  try {
    const { stdout, stderr } = await execFileAsync(nodeBin, [rt.script, ...args], {
      env: { ...process.env, ...rt.env },
      maxBuffer: 20 * 1024 * 1024,
      timeout: 60_000,
    })
    return (stdout || stderr || '').trim()
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    const detail = (e.stderr || e.stdout || e.message || '执行失败').trim()
    throw new Error(`Archery 执行失败：${detail}`)
  }
}

async function queryArcheryRows(
  dataDir: string,
  archeryState: SkillState | undefined,
  instance: string,
  db: string,
  sql: string,
  limit = 500,
): Promise<{ rows: Record<string, unknown>[]; elapsedMs: number }> {
  const t0 = Date.now()
  const raw = await runArcheryCli(dataDir, archeryState, [
    'query',
    instance,
    db,
    sql,
    '--limit',
    String(limit),
  ])
  const idx = raw.indexOf('{')
  if (idx < 0) throw new Error(`Archery 返回非 JSON：${raw.slice(0, 300)}`)
  const parsed = JSON.parse(raw.slice(idx)) as { columns?: string[]; rows?: unknown[][] }
  const cols = parsed.columns ?? []
  const rows = (parsed.rows ?? []).map((arr) => {
    const obj: Record<string, unknown> = {}
    cols.forEach((c, i) => {
      obj[c] = arr[i]
    })
    return obj
  })
  return { rows, elapsedMs: Date.now() - t0 }
}

export async function handleDataRepairCommand(
  cmd: Record<string, unknown>,
  ctx: DataRepairCommandCtx,
): Promise<boolean> {
  const { dataDir, getSkillState, send } = ctx
  const reqId = cmd.requestId ?? null
  const repairCfg = getSkillState('data-repair')?.config ?? {}
  const defInstance = (repairCfg.instance || DEFAULT_INSTANCE).trim()
  const defDb = (repairCfg.defaultDb || DEFAULT_DB).trim()
  const defThreshold = Number(repairCfg.threshold || DEFAULT_THRESHOLD) || DEFAULT_THRESHOLD

  switch (cmd.cmd) {
    case 'data-repair-dbs': {
      const instance = String(cmd.instance ?? '').trim() || defInstance
      try {
        const raw = await runArcheryCli(dataDir, getSkillState('archery'), ['dbs', instance])
        const dbs = raw
          .split(/\r?\n/)
          .map((l) => l.replace(/^\s*[-*•]\s*/, '').trim())
          .filter((l) => l && !l.startsWith('共 ') && !l.startsWith('['))
        send({
          type: 'data-repair-dbs',
          requestId: reqId,
          ok: true,
          instance,
          defaultDb: defDb,
          defaultThreshold: defThreshold,
          dbs,
        })
      } catch (e) {
        send({
          type: 'data-repair-dbs',
          requestId: reqId,
          ok: false,
          instance,
          defaultDb: defDb,
          defaultThreshold: defThreshold,
          dbs: [],
          error: (e as Error).message,
        })
      }
      return true
    }

    case 'data-repair-detect': {
      const instance = String(cmd.instance ?? '').trim() || defInstance
      const db = cleanDbName(cmd.db, defDb)
      const threshold = Number(cmd.threshold ?? defThreshold) || defThreshold
      try {
        const startTime = sanitizeDateTime(cmd.startTime, '')
        const endTime = sanitizeDateTime(cmd.endTime, '')
        if (!startTime || !endTime) throw new Error('请指定起止时间')
        const sql = await renderRepairTemplate(
          dataDir,
          'detect_zero_drop.sql',
          {
            start_time: startTime,
            end_time: endTime,
            key_filter: buildKeyFilter(cmd.meters),
            positive_min: 0,
            threshold_ratio: threshold,
          },
          true,
        )
        const { rows, elapsedMs } = await queryArcheryRows(
          dataDir,
          getSkillState('archery'),
          instance,
          db,
          sql,
          300,
        )
        send({
          type: 'data-repair-detect',
          requestId: reqId,
          ok: true,
          instance,
          db,
          startTime,
          endTime,
          elapsedMs,
          blocks: rows,
        })
      } catch (e) {
        send({
          type: 'data-repair-detect',
          requestId: reqId,
          ok: false,
          blocks: [],
          error: (e as Error).message,
        })
      }
      return true
    }

    case 'data-repair-preview': {
      const instance = String(cmd.instance ?? '').trim() || defInstance
      const db = cleanDbName(cmd.db, defDb)
      const threshold = Number(cmd.threshold ?? defThreshold) || defThreshold
      const ruleId = String(cmd.ruleId ?? 'R01_ZERO_DROP').trim() || 'R01_ZERO_DROP'
      try {
        const startTime = sanitizeDateTime(cmd.startTime, '')
        const endTime = sanitizeDateTime(cmd.endTime, '')
        if (!startTime || !endTime) throw new Error('请指定起止时间')
        const keyFilter = buildKeyFilter(cmd.meterId ?? cmd.meters)
        const blockFilter = buildBlockFilter({
          meterId: cmd.meterId,
          segment: cmd.segment,
          pointCode: cmd.pointCode,
          blockStart: cmd.blockStart,
          blockEnd: cmd.blockEnd,
        })
        const previewSql = await renderRepairTemplate(
          dataDir,
          'preview_zero_drop.sql',
          {
            start_time: startTime,
            end_time: endTime,
            key_filter: keyFilter,
            block_filter: blockFilter,
            positive_min: 0,
          },
          true,
        )
        const { rows, elapsedMs } = await queryArcheryRows(
          dataDir,
          getSkillState('archery'),
          instance,
          db,
          previewSql,
          500,
        )
        const batchId = String(cmd.batchId ?? '').trim() || defaultBatchId()
        const applySql = await renderRepairTemplate(
          dataDir,
          'apply_zero_drop.sql',
          {
            start_time: startTime,
            end_time: endTime,
            key_filter: keyFilter,
            block_filter: blockFilter,
            positive_min: 0,
            threshold_ratio: threshold,
            batch_id: batchId,
            rule_id: ruleId,
          },
          false,
        )
        const sqlDigest = createHash('sha256').update(applySql).digest('hex').slice(0, 16)
        const rollbackSql = await renderRepairTemplate(
          dataDir,
          'rollback_zero_drop.sql',
          { batch_id: batchId, rule_id: ruleId },
          false,
        )
        send({
          type: 'data-repair-preview',
          requestId: reqId,
          ok: true,
          elapsedMs,
          batchId,
          sqlDigest,
          rows,
          applySql,
          rollbackSql,
        })
      } catch (e) {
        send({
          type: 'data-repair-preview',
          requestId: reqId,
          ok: false,
          rows: [],
          error: (e as Error).message,
        })
      }
      return true
    }

    case 'data-repair-rollback': {
      const batchId = String(cmd.batchId ?? '').trim()
      const ruleId = String(cmd.ruleId ?? 'R01_ZERO_DROP').trim() || 'R01_ZERO_DROP'
      try {
        if (!batchId || !/^[A-Za-z0-9_-]+$/.test(batchId)) {
          throw new Error('请输入合法的 batch_id（仅字母/数字/下划线/短横线）')
        }
        const rollbackSql = await renderRepairTemplate(
          dataDir,
          'rollback_zero_drop.sql',
          { batch_id: batchId, rule_id: ruleId },
          false,
        )
        const sqlDigest = createHash('sha256').update(rollbackSql).digest('hex').slice(0, 16)
        send({
          type: 'data-repair-rollback',
          requestId: reqId,
          ok: true,
          batchId,
          sqlDigest,
          rollbackSql,
        })
      } catch (e) {
        send({
          type: 'data-repair-rollback',
          requestId: reqId,
          ok: false,
          error: (e as Error).message,
        })
      }
      return true
    }

    default:
      return false
  }
}
