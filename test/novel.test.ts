import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  buildContextPack,
  checkChapterText,
  commitChapter,
  exportNovel,
  getNovelStatus,
  initNovel,
  reindexNovel,
  resolveNovelDir,
  searchNovel,
  updateBible,
  updateCharacter,
  updateOutline,
  writeChapter,
} from '../src/core/novel.ts'
import { createNovelTools } from '../src/tools/novel.ts'
import { formatSkillsContext, skillDefOf } from '../src/core/skills.ts'
import { detectVerifier, runVerifier } from '../src/core/verify.ts'
import { createSubagentTool } from '../src/tools/subagent.ts'

test('novel: init 建骨架且拒绝重复 init，路径穿越被拦截', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-novel-init-'))
  const dir = resolveNovelDir(root, 'novel')
  const meta = await initNovel(dir, { title: '太初问道', genre: ['玄幻', '升级流'], chapterTarget: 2000 })
  assert.equal(meta.title, '太初问道')
  assert.equal(existsSync(join(dir, 'novel.json')), true)
  assert.equal(existsSync(join(dir, 'bible/rules.md')), true)
  assert.equal(existsSync(join(dir, 'outline/master.md')), true)

  await assert.rejects(() => initNovel(dir, { title: '重复' }), /已存在/)
  assert.throws(() => resolveNovelDir(root, '../escape'), /非法工程子目录/)
})

test('novel: 写章、提交、状态更新、伏笔台账、上下文包组装与导出全流程', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-novel-flow-'))
  const dir = resolveNovelDir(root, 'novel')
  await initNovel(dir, { title: '青锋录', chapterTarget: 1000, taboo: ['降智反派'] })

  await updateBible(dir, 'power-system', '# 力量体系\n\n1. 凡人\n2. 炼气一层\n3. 炼气二层\n4. 炼气三层\n')
  await updateBible(dir, 'glossary', '# 专有名词\n\n青石镇 | 轻石镇, 清石镇 | 边陲小镇\n')
  await updateCharacter(dir, {
    id: 'lin-feng',
    name: '林风',
    aliases: ['风哥', '林小子'],
    faction: '青云宗',
    importance: 'main',
    content: '# 林风\n\n性格沉稳果断，不圣母。',
    initialState: { status: 'alive', realm: '炼气一层', location: '青石镇', items: ['残图'] },
  })
  await updateCharacter(dir, {
    id: 'heisha',
    name: '黑煞',
    aliases: ['黑煞长老'],
    faction: '血刀门',
    importance: 'supporting',
    content: '# 黑煞\n\n血刀门外门执事。',
    initialState: { status: 'alive', realm: '炼气二层' },
  })
  await updateOutline(dir, {
    scope: 'chapter',
    chapter: 1,
    content: '# 第一章章纲\n\n出场人物：风哥、黑煞\n目标：青石镇夜战，突破炼气二层并留下玉佩伏笔。',
  })

  // 组装第 1 章上下文包：应通过别名「风哥」命中 lin-feng 人物卡与状态
  const pack1 = await buildContextPack(dir, { chapter: 1, budgetTokens: 12000 })
  assert.match(pack1, /《青锋录》/)
  assert.match(pack1, /林风 \(lin-feng\)/)
  assert.match(pack1, /炼气一层/)
  assert.match(pack1, /第一章章纲/)

  // 写入第 1 章正文并提交（黑煞身亡，林风突破炼气二层，埋下伏笔 t-001）
  const ch1Body = '青石镇夜雨如注。林风握紧青锋剑，迎战血刀门黑煞。激战百招后黑煞伏诛，林风灵力暴涨突破炼气二层，却在黑煞怀中发现半块刻有林家族徽的玉佩。'.repeat(15)
  const w1 = await writeChapter(dir, { chapter: 1, title: '第一章 雨夜截杀', content: ch1Body, storyTime: '天元历元年七月初九' })
  assert.equal(w1.id, 'c0001')
  assert.ok(w1.words > 700)

  const c1 = await commitChapter(dir, {
    chapter: 1,
    summary: '林风在青石镇雨夜击杀黑煞，突破炼气二层，缴获刻有林家族徽的半块玉佩。',
    characters: ['lin-feng', 'heisha'],
    stateChanges: [
      { who: 'lin-feng', field: 'realm', from: '炼气一层', to: '炼气二层' },
      { who: 'lin-feng', field: 'items', add: ['林家玉佩'] },
      { who: 'heisha', field: 'status', to: 'dead' },
    ],
    threads: {
      opened: [{ id: 't-001', title: '林家玉佩来历', kind: 'mystery', plannedCloseAt: 'v01' }],
      advanced: [],
      closed: [],
    },
    hook: '玉佩背面渗出暗红血字',
  })
  assert.equal(c1.committed, true)

  const status = await getNovelStatus(dir)
  assert.equal(status.committedCount, 1)
  assert.equal(status.openThreads, 1)
  assert.equal(status.overdueThreads.length, 1)
  const lf = status.characters.find((c) => c.id === 'lin-feng')
  assert.equal(lf?.state.realm, '炼气二层')
  assert.ok(lf?.state.items?.includes('林家玉佩'))

  // 第 2 章上下文包应包含第 1 章摘要、结尾衔接和未收伏笔 t-001
  const pack2 = await buildContextPack(dir, { chapter: 2, budgetTokens: 12000 })
  assert.match(pack2, /t-001/)
  assert.match(pack2, /上一章（c0001）结尾衔接/)

  // 检索、重建索引与导出
  const hits = await searchNovel(dir, '玉佩')
  assert.match(hits, /c0001/)
  const idx = await reindexNovel(dir)
  assert.equal(idx.chapters, 1)
  const exp = await exportNovel(dir, 'md')
  assert.equal(exp.chapters, 1)
  assert.equal(existsSync(exp.path), true)
})

test('novel: 规则检查拦截专有名词错写、死人复活、境界倒退、关闭不存在伏笔与复读', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-novel-lint-'))
  const dir = resolveNovelDir(root, 'novel')
  await initNovel(dir, { title: '测试书', chapterTarget: 500, taboo: ['后宫'] })
  await updateBible(dir, 'power-system', '1. 炼气一层\n2. 炼气二层\n3. 炼气三层\n')
  await updateBible(dir, 'glossary', '青石镇 | 轻石镇 | 地名\n')
  await updateCharacter(dir, {
    id: 'zhangsan',
    name: '张三',
    content: '反派',
    initialState: { status: 'dead', realm: '炼气三层', lastChapter: 'c0001' },
  })
  await writeChapter(dir, {
    chapter: 1,
    title: '第一章',
    content: '这是一段用来测试前几章防复读机制的较长正文片段，确保超过四十个汉字之后会被一致性检查器准确识别出来。',
  })

  const badBody =
    '轻石镇外风雪交加，张三冷笑一声拔出长刀，竟然还想着开后宫。这是一段用来测试前几章防复读机制的较长正文片段，确保超过四十个汉字之后会被一致性检查器准确识别出来。'
  const issues = await checkChapterText(dir, 2, badBody, {
    stateChanges: [{ who: 'zhangsan', field: 'realm', from: '炼气三层', to: '炼气一层' }],
    closeThreads: ['t-999'],
  })
  const rules = new Set(issues.map((i) => i.rule))
  assert.ok(rules.has('glossary'), '应命中专有名词错写')
  assert.ok(rules.has('dead-character'), '应命中死人复活')
  assert.ok(rules.has('realm-regression'), '应命中境界倒退')
  assert.ok(rules.has('thread-missing'), '应命中不存在伏笔')
  assert.ok(rules.has('taboo'), '应命中禁忌词')
  assert.ok(rules.has('duplicate-text'), '应命中前章复读')
})

test('novel: 工具权限拆分、dangerOf 高危确认与 contextHint 动态注入进度', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-novel-tool-'))
  const states = { novel: { enabled: true, config: { dir: 'novel', chapterWords: '2000', autoReview: 'on' } } }
  const [readTool, writeTool] = createNovelTools({ root, states: () => states })
  assert.equal(readTool!.name, 'novel')
  assert.equal(readTool!.permission, 'read')
  assert.equal(writeTool!.name, 'novel_write')
  assert.equal(writeTool!.permission, 'write')

  // 修改硬设定应触发 dangerOf
  assert.ok(writeTool!.dangerOf?.({ action: 'bible_update', topic: 'rules', content: 'x' }))
  // 提交角色死亡应触发 dangerOf
  assert.ok(
    writeTool!.dangerOf?.({
      action: 'chapter_commit',
      chapter: 1,
      state_changes: [{ who: 'a', field: 'status', to: 'dead' }],
    }),
  )

  const ctx = { root, spillDir: root, maxOutputBytes: 65536 }
  const initRes = await writeTool!.run(ctx, { action: 'init', title: '九霄剑尊' })
  assert.equal(initRes.exitCode, 0)

  const hint = formatSkillsContext(states, { root })
  assert.match(hint, /《九霄剑尊》/)
  assert.match(hint, /未收伏笔 0 个/)

  // previewOf 生成 diff 预览
  const prev = await writeTool!.previewOf?.({ action: 'bible_update', topic: 'world', content: '# 新世界观\n\n九州大陆。' })
  assert.ok(prev && prev.path.endsWith('bible/world.md'))
  assert.ok(prev.added > 0)
})

test('novel(P1/P3): 时间线倒退检查、verify 闭环自动识别 novel check、SkillField toggle 与 subagent 独立模型', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-novel-p3-'))
  const dir = resolveNovelDir(root, 'novel')
  await initNovel(dir, { title: '剑来测试', chapterTarget: 500 })
  await updateBible(dir, 'glossary', '青石镇 | 轻石镇 | 地名\n')
  await writeChapter(dir, { chapter: 1, title: '第一章', content: '青石镇晴空万里。', storyTime: '312年7月10日' })
  await commitChapter(dir, { chapter: 1, summary: '第一章摘要', storyTime: '312年7月10日', force: true })

  // 时间线倒退（312年7月8日 < 312年7月10日）应触发 warn
  const issues = await checkChapterText(dir, 2, '青石镇微风拂面。', { storyTime: '312年7月8日' })
  assert.ok(issues.some((i) => i.rule === 'timeline-regression'))

  // verify 闭环自动识别 novel/novel.json
  const v = detectVerifier(root)
  assert.ok(v && v.label === 'novel check')
  const okRes = await runVerifier(v!, { root })
  assert.equal(okRes.ok, true)

  // 写入带专有名词错写的第 2 章 -> verify 应报失败
  await writeChapter(dir, { chapter: 2, title: '第二章', content: '轻石镇起风了。' })
  const failRes = await runVerifier(v!, { root })
  assert.equal(failRes.ok, false)
  assert.match(failRes.output, /glossary/)

  // SkillField toggle 元数据
  const novelDef = skillDefOf('novel')
  assert.equal(novelDef?.fields.find((f) => f.key === 'autoReview')?.type, 'toggle')
  assert.equal(novelDef?.fields.find((f) => f.key === 'chapterWords')?.type, 'number')

  // subagent 独立指定 model 透传
  let seenModel: string | undefined
  const subTool = createSubagentTool(async (req) => {
    seenModel = req.model
    return { ok: true, text: '审校通过', steps: 1, ms: 10 }
  })
  const subRes = await subTool.run({ root, spillDir: root, maxOutputBytes: 4096 }, { prompt: '审校第1章', model: 'deepseek-flash' })
  assert.equal(subRes.exitCode, 0)
  assert.equal(seenModel, 'deepseek-flash')
})
