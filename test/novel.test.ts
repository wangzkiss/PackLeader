import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  batchReplaceChapters,
  buildContextPack,
  checkChapterText,
  commitChapter,
  getNovelStatus,
  initNovel,
  readQualityReport,
  recordQuality,
  reindexNovel,
  searchNovel,
  trackCharacter,
  updateBible,
  updateCharacter,
  updateOutline,
  writeChapter,
} from '../src/core/novel.ts'
import { buildFtsMatchQuery, searchNovelFts, tokenizeForFts } from '../src/core/novel-search.ts'
import { detectGenreStyle } from '../src/core/novel-rules.ts'
import { formatSkillsContext } from '../src/core/skills.ts'
import { createNovelTools } from '../src/tools/novel.ts'

async function makeSandbox(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'pl-novel-'))
}

test('novel: 流派推断、L0 铁律注入与审校指南', async () => {
  assert.equal(detectGenreStyle(['玄幻', '幕后低调']), 'lowkey')
  assert.equal(detectGenreStyle(['都市', '种田经营']), 'farming')
  assert.equal(detectGenreStyle(['修仙'], 'reversal'), 'reversal')

  const root = await makeSandbox()
  const novelDir = join(root, 'novel')
  const meta = await initNovel(novelDir, { title: '苟在宗门当杂役', genre: ['玄幻', '幕后低调'] })
  assert.equal(meta.genreStyle, 'lowkey')

  const pack = await buildContextPack(novelDir, { chapter: 1 })
  assert.match(pack, /网文写作铁律/)
  assert.match(pack, /流派覆盖：幕后低调流/)

  const tools = createNovelTools({
    root,
    states: () => ({
      novel: { enabled: true, config: { dir: 'novel', reviewerModel: 'deepseek-reasoner', plannerModel: 'gpt-5' } },
    }),
  })
  const readTool = tools.find((t) => t.name === 'novel')!
  const guide = await readTool.run({} as never, { action: 'review_guide', chapter: 1 })
  assert.equal(guide.exitCode, 0)
  assert.match(guide.content, /4 维 40 分制/)
  assert.match(guide.content, /deepseek-reasoner/)
  assert.match(guide.content, /幕后低调流/)

  const hint = formatSkillsContext(
    { novel: { enabled: true, config: { dir: 'novel', reviewerModel: 'deepseek-reasoner', plannerModel: 'gpt-5' } } },
    { root },
  )
  assert.match(hint, /deepseek-reasoner/)
  assert.match(hint, /gpt-5/)
})

test('novel: 双轨修为（realm/publicRealm）与全书角色轨迹排查（含疑似倒退与缺席）', async () => {
  const root = await makeSandbox()
  const novelDir = join(root, 'novel')
  await initNovel(novelDir, { title: '长生录', genre: ['修仙'] })
  await updateBible(
    novelDir,
    'power-system',
    '# 力量体系\n\n1. 凡人\n2. 炼气一层\n3. 炼气三层\n4. 筑基期\n5. 金丹期\n',
  )
  await updateCharacter(novelDir, {
    id: 'lin-yuan',
    name: '林渊',
    aliases: ['阿渊'],
    importance: 'main',
    content: '# 林渊\n谨慎稳健。',
    initialState: { status: 'alive', realm: '筑基期', publicRealm: '炼气一层' },
  })

  await writeChapter(novelDir, {
    chapter: 1,
    title: '初入外门',
    content: '林渊压制气息，对外只露出炼气一层的波动，悄悄领了杂役令牌。',
  })
  await commitChapter(novelDir, {
    chapter: 1,
    summary: '林渊隐藏修为入外门',
    characters: ['lin-yuan'],
    stateChanges: [{ who: 'lin-yuan', field: 'publicRealm', to: '炼气三层' }],
  })

  await writeChapter(novelDir, {
    chapter: 2,
    title: '灵田暗战',
    content: '林渊出手间已达筑基期威力，一掌震退妖兽。',
  })
  await writeChapter(novelDir, {
    chapter: 3,
    title: '意外回落',
    content: '林渊此时展现的仍是炼气一层，旁人毫无察觉。',
  })
  // 连续 3 章不写林渊，触发缺席提醒
  await writeChapter(novelDir, { chapter: 4, title: '宗门议事', content: '长老在殿内商议大比事宜。' })
  await writeChapter(novelDir, { chapter: 5, title: '山外风声', content: '魔修探子潜伏在青云山脚。' })
  await writeChapter(novelDir, { chapter: 6, title: '黑市交易', content: '坊市中暗流涌动。' })

  const state = JSON.parse(await readFile(join(novelDir, 'memory/state.json'), 'utf8'))
  assert.equal(state['lin-yuan'].publicRealm, '炼气三层')
  assert.equal(state['lin-yuan'].realmHistory.length, 1)

  const report = await trackCharacter(novelDir, '阿渊')
  assert.match(report, /林渊 \(lin-yuan\)/)
  assert.match(report, /对外展示:炼气三层/)
  assert.match(report, /疑似倒退/)
  assert.match(report, /缺席提示/)
})

test('novel: 4 条新增零 token 规则检查（出戏词 / AI 腔 / 未定义境界 / 核心角色失踪）', async () => {
  const root = await makeSandbox()
  const novelDir = join(root, 'novel')
  await initNovel(novelDir, { title: '试炼记', genre: ['玄幻'], chapterTarget: 800 })
  await updateBible(novelDir, 'power-system', '# 力量体系\n\n1. 炼气期\n2. 筑基期\n')
  await updateCharacter(novelDir, {
    id: 'su-qing',
    name: '苏晴',
    importance: 'main',
    content: '# 苏晴',
    initialState: { status: 'alive', lastChapter: 'c0001' },
  })

  const body = [
    '# 第 6 章 试炼',
    '',
    '主角想起第1章发生的事，心里暗自盘算。他如今距离破虚境只有一步之遥，但周围环境十分安静。',
    '这东西不是普通丹药，而是秘宝。他不是胆怯，而是谨慎。对手不是弱者，而是强敌。此行不是游历，而是搏命。',
    '这是一段超过四十个字的纯旁白描写，没有任何人物开口说话，只是反复在内心权衡利弊得失，显得节奏有些拖沓缓慢。',
    '这又是第二段超过四十个字的纯旁白描写，依然没有任何人物开口对话，继续在脑中复盘前因后果和各种可能的变化。',
    '这是第三段超过四十个字的纯内心独白描写，既没有动作交锋也没有语言碰撞，纯粹在原地反复思索接下来的每一步棋。',
    '这是第四段超过四十个字的纯内心戏描写，读起来像论文分析一样平铺直叙，完全缺少网文应有的对话拉扯与现场画面感。',
  ].join('\n\n')

  const issues = await checkChapterText(novelDir, 6, body)
  const rules = new Set(issues.map((i) => i.rule))
  assert.ok(rules.has('meta-leak'), '应检出第1章与主角出戏词')
  assert.ok(rules.has('ai-cliche'), '应检出高频不是…而是…或连续无对话旁白')
  assert.ok(rules.has('unknown-realm'), '应检出未定义境界「破虚境」')
  assert.ok(rules.has('missing-character'), '应检出主要角色苏晴连续 5 章未出场')
  // 「环境」属于常见日常词，不应误报
  const realmMsg = issues.find((i) => i.rule === 'unknown-realm')?.message ?? ''
  assert.ok(realmMsg.includes('破虚境'))
  assert.ok(!realmMsg.includes('环境'))
})

test('novel: 审校质量评分落盘与趋势统计 + 跨章节安全批量替换与自动备份', async () => {
  const root = await makeSandbox()
  const novelDir = join(root, 'novel')
  await initNovel(novelDir, { title: '剑道长歌', genre: ['玄幻'] })

  await writeChapter(novelDir, { chapter: 1, title: '起程', content: '青云宗外门弟子陆沉收起青云宗令牌。' })
  await writeChapter(novelDir, { chapter: 2, title: '试剑', content: '陆沉在青云宗演武场拔剑。' })

  // 质量评分记录与趋势
  const r1 = await recordQuality(novelDir, { chapter: 1, score: 30, highIssues: 1, summary: '前段略拖' })
  assert.equal(r1.record.passed, false)
  const r2 = await recordQuality(novelDir, { chapter: 2, score: 36, highIssues: 0, summary: '节奏利落' })
  assert.equal(r2.record.passed, true)
  const qText = await readQualityReport(novelDir)
  assert.match(qText, /均分 33\.0/)
  assert.match(qText, /↑ 上升/)
  const st = await getNovelStatus(novelDir)
  assert.equal(st.quality?.count, 2)
  assert.equal(st.quality?.trend, 'up')

  // 批量替换：先 dryRun，再真写盘
  const dry = await batchReplaceChapters(novelDir, { oldText: '青云宗', newText: '太虚宗', dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.modifiedChapters, 2)
  assert.equal(dry.totalReplacements, 3)
  assert.equal(dry.backupDir, undefined)

  const real = await batchReplaceChapters(novelDir, { oldText: '青云宗', newText: '太虚宗', fromChapter: 1, toChapter: 2 })
  assert.equal(real.modifiedChapters, 2)
  assert.equal(real.totalReplacements, 3)
  assert.ok(real.backupDir && existsSync(join(real.backupDir, 'c0001.md')))

  const c1 = await readFile(join(novelDir, 'chapters/v01/c0001.md'), 'utf8')
  assert.ok(c1.includes('太虚宗外门弟子陆沉收起太虚宗令牌'))
  assert.ok(!c1.includes('青云宗'))
})

test('novel: SQLite FTS5 中文 bi-gram 模糊检索、自动回落与 L5 历史情节召回', async () => {
  assert.equal(tokenizeForFts('玄天玉佩'), '玄天 天玉 玉佩')
  assert.match(buildFtsMatchQuery('林渊在哪章得到的玄天玉佩'), /林渊/)
  assert.match(buildFtsMatchQuery('林渊在哪章得到的玄天玉佩'), /玄天 天玉 玉佩/)

  const root = await makeSandbox()
  const novelDir = join(root, 'novel')
  await initNovel(novelDir, { title: '玉佩传', genre: ['玄幻'] })
  await updateBible(novelDir, 'world', '# 世界观\n\n太古时期遗落九枚玄天玉佩，可镇压心魔。')

  await writeChapter(novelDir, {
    chapter: 1,
    title: '古井奇遇',
    content: '林渊在荒废古井底部摸到一枚温润的玄天玉佩，触手生温。',
  })
  await commitChapter(novelDir, {
    chapter: 1,
    summary: '林渊在古井中拾得玄天玉佩',
    newFacts: ['玄天玉佩可隔绝外人神识探查'],
  })

  for (let ch = 2; ch <= 7; ch++) {
    await writeChapter(novelDir, { chapter: ch, title: `日常第${ch}章`, content: `第${ch}日风平浪静，众人照常修炼。` })
    await commitChapter(novelDir, { chapter: ch, summary: `第${ch}日日常修炼` })
  }

  const idxRes = await reindexNovel(novelDir)
  assert.ok(idxRes.ftsDocs > 0)
  assert.ok(existsSync(join(novelDir, '.index/search.db')))

  // 自然语言问句：精确正则不命中，auto 模式应自动回落 FTS5 并召回第 1 章与设定
  const autoOut = await searchNovel(novelDir, '林渊在哪章得到的玄天玉佩')
  assert.match(autoOut, /FTS5 模糊检索/)
  assert.match(autoOut, /c0001/)

  // 显式 fuzzy 检索可命中摘要/新事实
  const hits = await searchNovelFts(novelDir, '隔绝 神识 探查', { kinds: ['summary'] })
  assert.ok(hits.length >= 1)
  assert.equal(hits[0]!.chapterNum, 1)

  // L5 上下文包：第 8 章章纲提到玄天玉佩时，应从早期章节（<=第 2 章）召回历史片段
  await updateOutline(novelDir, { scope: 'chapter', chapter: 8, content: '本章林渊首次催动玄天玉佩屏蔽长老神识探查。' })
  const pack = await buildContextPack(novelDir, { chapter: 8 })
  assert.match(pack, /模糊召回/)
  assert.match(pack, /c0001/)
})

test('novel: 状态同步防 undefined、伏笔短 ID 与句边界截断、局部重复检测、审校门禁与事实台账', async () => {
  const root = await makeSandbox()
  const novelDir = join(root, 'novel')
  await initNovel(novelDir, { title: '万宗账测试', genre: ['玄幻', '宗门经营'] })
  await updateCharacter(novelDir, {
    id: 'lu-zhao',
    name: '陆昭',
    aliases: ['小账房'],
    importance: 'main',
    content: '# 陆昭',
    initialState: { status: '抄录生', items: ['旧算盘'] },
  })
  await updateCharacter(novelDir, {
    id: 'he-shou-zhuo',
    name: '何守拙',
    importance: 'supporting',
    content: '# 何守拙',
    initialState: { status: '老账房', items: ['半部《量天册》'] },
  })

  // 1. 局部拼接重复句检测（含跨分割线）
  const dupBody = [
    '# 第 1 章 交接',
    '',
    '陆昭把书收进怀里，点了头。',
    '',
    '——',
    '',
    '陆昭把书塞进怀里，从后屋出来。',
  ].join('\n')
  const dupIssues = await checkChapterText(novelDir, 1, dupBody)
  assert.ok(dupIssues.some((i) => i.rule === 'local-repeat'), '应检出跨分割线的拼接重复句')

  await writeChapter(novelDir, {
    chapter: 1,
    title: '交接',
    storyTime: '元熙二十七年 正月初四',
    content: '正月初四，何守拙把半部《量天册》交给陆昭，叮嘱他莫查那笔三万块杂支。',
  })

  // 2. 审校门禁：存在 P0 高危问题时拦截提交
  await recordQuality(novelDir, { chapter: 1, score: 26, highIssues: 1, summary: '存在 P0 数值冲突' })
  const blocked = await commitChapter(novelDir, {
    chapter: 1,
    summary: '正月初四，陆昭接过半部《量天册》。',
  })
  assert.equal(blocked.committed, false)
  assert.ok(blocked.issues.some((i) => i.rule === 'quality-gate' && i.level === 'error'))

  // 修复后重新评分：无高危但未达标，放行并给 warn
  await recordQuality(novelDir, { chapter: 1, score: 31, highIssues: 0, summary: '无高危但略闷' })

  // 3. 状态同步容错（兼容非标 { id, change }、中文名映射、items 增删、禁止写入 undefined）+ 伏笔短 ID 与自然句截断
  const res1 = await commitChapter(novelDir, {
    chapter: 1,
    summary:
      '正月初四，陆昭拿账页问何守拙。老人按住纸说别查，讲三不可与二十年前中州旧案，认出九瓣宝纹是东荒万宝阁；取出半部《量天册》交给陆昭，并教他练成第一枚气机印，从此抄的账由他自己按印。',
    characters: ['陆昭', 'undefined', ''],
    stateChanges: [
      { id: 'lu-zhao', change: '学会第一枚气机印' } as never,
      { who: '小账房', field: 'items', add: ['半部《量天册》'] },
      { who: '何守拙', field: 'items', remove: ['半部《量天册》'] },
      { who: '', field: 'status', to: '不应写入' },
    ],
    newFacts: ['青阳脉去年岁收 831400 下品灵石', '九瓣宝纹为东荒万宝阁印记'],
    threads: {
      opened: ['九瓣宝纹印的真实来历'],
      advanced: [],
      closed: [],
    },
  })
  assert.equal(res1.committed, true)
  assert.ok(res1.issues.some((i) => i.rule === 'quality-gate' && i.level === 'warn'))

  const state = JSON.parse(await readFile(join(novelDir, 'memory/state.json'), 'utf8'))
  assert.equal('undefined' in state, false, 'state.json 不得出现 undefined 键')
  assert.equal('' in state, false, 'state.json 不得出现空键')
  assert.ok(state['lu-zhao'].items.includes('半部《量天册》'))
  assert.ok(!state['he-shou-zhuo'].items.includes('半部《量天册》'))
  assert.ok(state['lu-zhao'].notes?.some((n: string) => n.includes('学会第一枚气机印')))

  const threads = JSON.parse(await readFile(join(novelDir, 'memory/threads.json'), 'utf8'))
  assert.equal(threads.length, 1)
  assert.equal(threads[0].id, 'T001', '长中文伏笔应自动分配短 ID')
  assert.equal(threads[0].title, '九瓣宝纹印的真实来历')
  assert.match(threads[0].notes[0], /[。；，！？]…$/, '超长摘要备注应在标点边界截断而非半词截断')

  // 4. 第 2 章 context_pack 应注入 L2 近期已确立事实与数值台账，且支持按 title 关闭伏笔
  const pack2 = await buildContextPack(novelDir, { chapter: 2 })
  assert.match(pack2, /近期已确立事实与数值台账/)
  assert.match(pack2, /831400 下品灵石/)

  await writeChapter(novelDir, { chapter: 2, title: '水落石出', content: '陆昭查明了九瓣宝纹印的来历。' })
  const res2 = await commitChapter(novelDir, {
    chapter: 2,
    summary: '陆昭查明宝纹来历',
    threads: { opened: [], advanced: [], closed: ['九瓣宝纹印的真实来历'] },
  })
  assert.equal(res2.committed, true)
  const threadsAfter = JSON.parse(await readFile(join(novelDir, 'memory/threads.json'), 'utf8'))
  assert.equal(threadsAfter[0].status, 'closed')
  assert.equal(threadsAfter[0].closedAt, 'c0002')
})


test('novel: 同工作目录支持多部小说同时立项、按 book/dir 独立读写与 projects 发现', async (t) => {
  const { rm: rmDir } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'pl-novel-multi-'))
  t.after(() => rmDir(root, { recursive: true, force: true }))
  const { createNovelTools } = await import('../src/tools/novel.ts')
  const { discoverNovelProjects } = await import('../src/core/novel.ts')
  const tools = createNovelTools({
    root,
    states: () => ({ novel: { enabled: true, config: { dir: 'novel' } } }),
  })
  const readTool = tools.find((x) => x.name === 'novel')!
  const writeTool = tools.find((x) => x.name === 'novel_write')!

  // 1) 立项第一部：落在默认 novel/
  const r1 = await writeTool.run({} as never, { action: 'init', title: '失物招领' })
  assert.equal(r1.exitCode, 0)
  // 2) 同工作目录继续立项第二部：自动分目录到 novel/停在三点十七分的表/，绝不报「已存在」
  const r2 = await writeTool.run({} as never, { action: 'init', title: '停在三点十七分的表' })
  assert.equal(r2.exitCode, 0)
  assert.match(r2.content, /停在三点十七分的表/)

  // 3) 两部各自写第 1 章互不干扰
  await writeTool.run({} as never, { action: 'chapter_write', book: '失物招领', chapter: 1, title: '雨夜伞', content: '失物招领正文' })
  await writeTool.run({} as never, { action: 'chapter_write', book: '停在三点十七分的表', chapter: 1, title: '旧表', content: '停表正文' })

  const list = await discoverNovelProjects(root, 'novel')
  assert.equal(list.length, 2)
  assert.ok(list.some((p) => p.title === '失物招领' && p.chapterCount === 1))
  assert.ok(list.some((p) => p.title === '停在三点十七分的表' && p.chapterCount === 1))

  const projOut = await readTool.run({} as never, { action: 'projects' })
  assert.equal(projOut.exitCode, 0)
  assert.match(projOut.content, /共有 2 部小说工程/)
  assert.match(projOut.content, /失物招领/)
  assert.match(projOut.content, /停在三点十七分的表/)

  const ch2 = await readTool.run({} as never, { action: 'chapter_read', book: '停在三点十七分的表', chapter: 1 })
  assert.match(ch2.content, /停表正文/)
  assert.doesNotMatch(ch2.content, /失物招领正文/)
})
