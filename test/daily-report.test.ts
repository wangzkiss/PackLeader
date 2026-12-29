import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Session } from '../src/core/session.ts'
import {
  collectDailySessions,
  fallbackBuildDailyReport,
  formatLocalDate,
  generateDailyReportWithLlm,
  listDailyReports,
  loadDailyReport,
  saveDailyReport,
  shortDateLabel,
} from '../src/core/daily-report.ts'
import type { OpenAiClient } from '../src/llm/openai.ts'

describe('daily-report plugin core', () => {
  let tempDir = ''

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pl-daily-report-'))
  })

  after(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('collects today sessions with tagRules and excludes unselected ones', async () => {
    const today = formatLocalDate(new Date())
    const s1 = await Session.create(tempDir, {
      cwd: 'D:\\zuolin\\datawarehouse',
      model: 'demo',
      baseURL: 'http://localhost',
      mode: 'guarded',
      version: '0.1.8',
    })
    await s1.append({ kind: 'turn/start', turn: 1 })
    await s1.append({ kind: 'user/message', text: '处理数仓楚江租户设备点位整点丢失问题' })
    await s1.append({
      kind: 'assistant/message',
      text: '已修复楚江租户点位对齐逻辑并验证通过。',
      reasoning: '',
      toolCalls: [],
      ms: 100,
      finish: 'stop',
    })
    await s1.append({ kind: 'turn/end', turn: 1, reason: 'done' })

    const s2 = await Session.create(tempDir, {
      cwd: 'D:\\projects\\shuguang',
      model: 'demo',
      baseURL: 'http://localhost',
      mode: 'guarded',
      version: '0.1.8',
    })
    await s2.append({ kind: 'turn/start', turn: 1 })
    await s2.append({ kind: 'user/message', text: '修复2026年基准值和节能量接口问题' })
    await s2.append({
      kind: 'assistant/message',
      text: '已定位并修复接口日期范围计算 bug。',
      reasoning: '',
      toolCalls: [],
      ms: 120,
      finish: 'stop',
    })
    await s2.append({ kind: 'turn/end', turn: 1, reason: 'done' })

    const cfg = { tagRules: 'datawarehouse=数智能效,shuguang=曙光医院' }
    const allToday = await collectDailySessions(tempDir, today, { config: cfg })
    assert.equal(allToday.sessions.length, 2)
    assert.ok(allToday.sessions.some((s) => s.projectTag === '数智能效'))
    assert.ok(allToday.sessions.some((s) => s.projectTag === '曙光医院'))

    const filtered = await collectDailySessions(tempDir, today, { config: cfg, excludeSessionIds: [s2.id] })
    assert.equal(filtered.sessions.length, 1)
    assert.equal(filtered.sessions[0]!.sessionId, s1.id)

    const fallback = fallbackBuildDailyReport(today, allToday.sessions)
    assert.ok(fallback.startsWith(shortDateLabel(today)))
    assert.match(fallback, /1、【/)
  })

  it('generates formatted report via LLM and archives locally', async () => {
    const date = '2026-12-29'
    const fakeLlm = {
      async chat() {
        return {
          text:
            '```text\n12-29\n1、【曙光医院】修复2026年基准值和节能量接口问题；\n2、【数智能效】处理数仓楚江租户设备点位整点丢失，数仓兼容问题\n```',
          reasoning: '',
          toolCalls: [],
          finish: 'stop',
        }
      },
    } as unknown as OpenAiClient

    const out = await generateDailyReportWithLlm(fakeLlm, date, [
      {
        sessionId: 's-demo-1',
        title: '修复接口',
        cwd: 'D:\\shuguang',
        projectTag: '曙光医院',
        turnCount: 1,
        lastAt: Date.now(),
        excerpts: [{ at: Date.now(), userText: '修接口', assistantSummary: '修好了', touchedFiles: [] }],
      },
    ])
    assert.equal(
      out,
      '12-29\n1、【曙光医院】修复2026年基准值和节能量接口问题；\n2、【数智能效】处理数仓楚江租户设备点位整点丢失，数仓兼容问题',
    )

    await saveDailyReport(tempDir, date, out)
    const loaded = await loadDailyReport(tempDir, date)
    assert.equal(loaded.exists, true)
    assert.equal(loaded.content, out)

    const list = await listDailyReports(tempDir)
    assert.equal(list.length, 1)
    assert.equal(list[0]!.date, date)
    assert.equal(list[0]!.lineCount, 2)
  })
})
