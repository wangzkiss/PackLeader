#!/usr/bin/env node
/**
 * 数据补数（R01_ZERO_DROP）只读巡检 / 逐行预览 / HTML 对比页 / 工单 SQL 生成器
 * 安全边界：
 *   - 只读查询（detect / preview）一律复用 archery_api.mjs 走 Archery 平台审计；
 *   - 写操作（apply / rollback）只渲染 SQL 与 sha256 指纹，不自动执行，交由 Archery 网页工单人工审批。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SQL_DIR = __dirname
const ARCHERY_SCRIPT =
  process.env.ARCHERY_API_SCRIPT || resolve(__dirname, '..', 'archery', 'archery_api.mjs')
const DEFAULT_INSTANCE = '数智能效saas现网-doris'

function parseArgs(argv) {
  const cmd = argv[0]
  const opts = {}
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i]
    if (tok.startsWith('--')) {
      const key = tok.slice(2)
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        opts[key] = true
      } else {
        opts[key] = next
        i++
      }
    }
  }
  return { cmd, opts }
}

function stripSqlComments(sql) {
  return sql
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildKeyFilter(metersRaw) {
  if (!metersRaw) return ''
  const ids = String(metersRaw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const id of ids) {
    if (!/^\d+$/.test(id)) {
      throw new Error(`非法 meter_id: ${id}（仅允许纯数字）`)
    }
  }
  return ids.length ? `AND src.meter_id IN (${ids.join(',')})` : ''
}

function buildBlockFilter(opts) {
  const parts = []
  if (opts.meters) {
    const ids = String(opts.meters)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s))
    if (ids.length === 1) parts.push(`AND z.meter_id = ${ids[0]}`)
    else if (ids.length > 1) parts.push(`AND z.meter_id IN (${ids.join(',')})`)
  }
  if (opts.segment !== undefined && opts.segment !== '') {
    if (!/^\d+$/.test(String(opts.segment))) throw new Error(`非法 segment: ${opts.segment}`)
    parts.push(`AND z.segment = ${opts.segment}`)
  }
  if (opts['block-start']) {
    parts.push(`AND z.report_time >= '${String(opts['block-start']).replace(/'/g, '')}'`)
  }
  if (opts['block-end']) {
    parts.push(`AND z.report_time <= '${String(opts['block-end']).replace(/'/g, '')}'`)
  }
  return parts.join(' ')
}

function renderTemplate(fileName, vars, { compact = true } = {}) {
  const filePath = join(SQL_DIR, fileName)
  if (!existsSync(filePath)) throw new Error(`模板不存在: ${filePath}`)
  let text = readFileSync(filePath, 'utf8')
  for (const [k, v] of Object.entries(vars)) {
    text = text.split(`{${k}}`).join(String(v ?? ''))
  }
  return compact ? stripSqlComments(text).replace(/;+\s*$/, '') : text.trim()
}

function queryArchery(instance, db, sql, limit = 500) {
  const raw = execFileSync(
    process.execPath,
    [ARCHERY_SCRIPT, 'query', instance, db, sql, '--limit', String(limit)],
    { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
  )
  const idx = raw.indexOf('{')
  if (idx < 0) throw new Error(`Archery 返回异常:\n${raw}`)
  return JSON.parse(raw.slice(idx))
}

function rowsToObjects(res) {
  const cols = res.columns || []
  return (res.rows || []).map((r) => {
    const obj = {}
    cols.forEach((c, i) => {
      obj[c] = r[i]
    })
    return obj
  })
}

function defaultBatchId() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `BAT${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2))
  const instance = opts.instance || DEFAULT_INSTANCE
  const db = opts.db || 'chujiang_dm'
  const threshold = opts.threshold || '5.0'
  const positiveMin = opts['positive-min'] || '0'
  const ruleId = opts.rule || 'R01_ZERO_DROP'

  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(
      '用法: node repair_api.mjs <detect|preview|render-apply|render-rollback> [options]\n' +
        '  detect          --db DB --start "..." --end "..." [--meters 17,18] [--threshold 5.0] [--json]\n' +
        '  preview         --db DB --start "..." --end "..." [--meters 17] [--block-start "..."] [--json]\n' +
        '  render-apply    --start "..." --end "..." [--meters 17] [--batch BAT...] [--threshold 5.0]\n' +
        '  render-rollback --batch BAT... [--rule R01_ZERO_DROP]',
    )
    return
  }

  if (cmd === 'detect') {
    if (!opts.start || !opts.end) throw new Error('detect 必须指定 --start 和 --end')
    const sql = renderTemplate('detect_zero_drop.sql', {
      start_time: opts.start,
      end_time: opts.end,
      key_filter: buildKeyFilter(opts.meters),
      positive_min: positiveMin,
      threshold_ratio: threshold,
    })
    const res = queryArchery(instance, db, sql, Number(opts.limit || 200))
    const rows = rowsToObjects(res)
    if (opts.json) {
      console.log(JSON.stringify({ db, start: opts.start, end: opts.end, count: rows.length, blocks: rows }, null, 2))
    } else {
      console.log(`[detect] ${db} (${opts.start} ~ ${opts.end}) 命中 ${rows.length} 块:`)
      console.table(rows)
    }
    return
  }

  if (cmd === 'preview') {
    if (!opts.start || !opts.end) throw new Error('preview 必须指定 --start 和 --end')
    const keyFilter = buildKeyFilter(opts.meters)
    const blockFilter = buildBlockFilter(opts)
    const detectSql = renderTemplate('detect_zero_drop.sql', {
      start_time: opts.start,
      end_time: opts.end,
      key_filter: keyFilter,
      positive_min: positiveMin,
      threshold_ratio: threshold,
    })
    const previewSql = renderTemplate('preview_zero_drop.sql', {
      start_time: opts.start,
      end_time: opts.end,
      key_filter: keyFilter,
      block_filter: blockFilter,
      positive_min: positiveMin,
    })
    const blocks = rowsToObjects(queryArchery(instance, db, detectSql, 200))
    const rows = rowsToObjects(queryArchery(instance, db, previewSql, Number(opts.limit || 500)))
    const batchId = opts.batch || defaultBatchId()
    const applySql = renderTemplate(
      'apply_zero_drop.sql',
      {
        start_time: opts.start,
        end_time: opts.end,
        key_filter: keyFilter,
        block_filter: blockFilter,
        positive_min: positiveMin,
        threshold_ratio: threshold,
        batch_id: batchId,
        rule_id: ruleId,
      },
      { compact: false },
    )
    const digest = createHash('sha256').update(applySql).digest('hex').slice(0, 16)
    if (opts.json) {
      console.log(JSON.stringify({ db, batch_id: batchId, sql_digest: digest, blocks, rows, apply_sql: applySql }, null, 2))
    } else {
      console.log(`[preview] ${db} 命中块 ${blocks.length}，逐行预览 ${rows.length} 行 | batch=${batchId} | digest=${digest}`)
      console.table(rows.slice(0, 30))
    }
    return
  }

  if (cmd === 'render-apply') {
    if (!opts.start || !opts.end) throw new Error('render-apply 必须指定 --start 和 --end')
    const batchId = opts.batch || defaultBatchId()
    const sql = renderTemplate(
      'apply_zero_drop.sql',
      {
        start_time: opts.start,
        end_time: opts.end,
        key_filter: buildKeyFilter(opts.meters),
        block_filter: buildBlockFilter(opts),
        positive_min: positiveMin,
        threshold_ratio: threshold,
        batch_id: batchId,
        rule_id: ruleId,
      },
      { compact: false },
    )
    const digest = createHash('sha256').update(sql).digest('hex').slice(0, 16)
    console.log(`-- batch_id: ${batchId}\n-- sql_digest: ${digest}\n`)
    console.log(sql)
    return
  }

  if (cmd === 'render-rollback') {
    if (!opts.batch) throw new Error('render-rollback 必须指定 --batch <batch_id>')
    const sql = renderTemplate(
      'rollback_zero_drop.sql',
      { batch_id: opts.batch, rule_id: ruleId },
      { compact: false },
    )
    const digest = createHash('sha256').update(sql).digest('hex').slice(0, 16)
    console.log(`-- batch_id: ${opts.batch}\n-- sql_digest: ${digest}\n`)
    console.log(sql)
    return
  }

  throw new Error(`未知命令: ${cmd}`)
}

main()
