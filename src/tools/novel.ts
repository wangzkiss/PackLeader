/**
 * 长篇写作工具：拆分为只读工具 `novel` 与写入工具 `novel_write`，
 * 天然适配 Policy 的 read-only / guarded / full 权限档位，并接入检查点（targets）与高危变更确认（dangerOf）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { unifiedDiff, type DiffPreview } from '../core/diff.ts'
import type { Tool, ToolOutcome } from '../core/tools.ts'
import { needString, optNumber, optString } from '../core/tools.ts'
import type { SkillState } from '../core/skills.ts'
import {
  batchReplaceChapters,
  buildContextPack,
  checkAllChapters,
  commitChapter,
  discoverNovelProjects,
  exportNovel,
  formatChapterId,
  GENRE_STYLE_LABELS,
  getNovelStatus,
  initNovel,
  listNovelDirsSync,
  parseChapterNum,
  parseFrontmatter,
  readBible,
  readChapter,
  readCharacter,
  readMeta,
  readOutline,
  readQualityReport,
  recordQuality,
  reindexNovel,
  resetIndex,
  resolveNovelDir,
  safeNovelPath,
  sanitizeBookSubDir,
  sanitizeId,
  sanitizeVolume,
  searchNovel,
  statsNovel,
  trackCharacter,
  updateBible,
  updateCharacter,
  updateOutline,
  writeChapter,
  type CharacterLiveState,
  type ChapterSummary,
  type StateChange,
} from '../core/novel.ts'
import { buildReviewGuide, detectGenreStyle, NOVEL_GENRE_STYLES } from '../core/novel-rules.ts'

const READ_ACTIONS = [
  'projects',
  'status',
  'bible',
  'character',
  'character_track',
  'outline',
  'context_pack',
  'chapter_read',
  'threads',
  'search',
  'check',
  'quality',
  'review_guide',
  'stats',
] as const

const WRITE_ACTIONS = [
  'init',
  'bible_update',
  'character_update',
  'outline_update',
  'chapter_write',
  'chapter_commit',
  'quality_record',
  'batch_replace',
  'export',
  'reindex',
] as const

function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  return v.map((x) => String(x ?? '').trim()).filter(Boolean)
}

function formatIssues(issues: Array<{ level: string; rule: string; chapter?: string; message: string }>): string {
  if (!issues.length) return '规则检查通过（0 问题）。'
  return issues
    .map((i) => `[${i.level.toUpperCase()}][${i.rule}]${i.chapter ? ` ${i.chapter}` : ''} ${i.message}`)
    .join('\n')
}

export function createNovelTools(opts: {
  root: string
  states: () => Record<string, SkillState> | undefined
}): Tool[] {
  const getCfg = () => opts.states()?.novel
  const baseSubDir = () => getCfg()?.config?.dir?.trim() || 'novel'
  /** 按参数 dir / book 解析目标小说目录，支持同一工作目录下多部小说同时编写 */
  const resolveTargetDir = (args?: Record<string, unknown>, forInitTitle?: string): string => {
    const sub = baseSubDir()
    const rawDir = typeof args?.dir === 'string' ? args.dir.trim() : ''
    if (rawDir) return resolveNovelDir(opts.root, rawDir)

    const rawBook = typeof args?.book === 'string' ? args.book.trim() : ''
    const existing = listNovelDirsSync(opts.root, sub)
    if (rawBook) {
      const lower = rawBook.toLowerCase()
      const hit =
        existing.find((p) => p.title.toLowerCase() === lower || p.relDir.toLowerCase() === lower) ??
        existing.find((p) => p.title.toLowerCase().includes(lower) || p.relDir.toLowerCase().includes(lower))
      if (hit) return hit.novelDir
      return resolveNovelDir(opts.root, `${sub}/${sanitizeBookSubDir(rawBook)}`)
    }

    if (forInitTitle) {
      const defDir = resolveNovelDir(opts.root, sub)
      // 默认 novel/ 尚未立项时继续落入默认目录（兼容单书习惯）；若已有其他书，自动为新书建立独立子目录
      if (!existsSync(join(defDir, 'novel.json'))) return defDir
      return resolveNovelDir(opts.root, `${sub}/${sanitizeBookSubDir(forInitTitle)}`)
    }

    const defDir = resolveNovelDir(opts.root, sub)
    if (existsSync(join(defDir, 'novel.json'))) return defDir
    if (existing.length > 0) return existing[0]!.novelDir
    return defDir
  }
  const disabledOutcome = (): ToolOutcome => ({
    content: '技能 novel（长篇写作）未启用：请在 设置 → 插件与 MCP → 长篇写作 中开启。',
    exitCode: 1,
  })

  const readTool: Tool = {
    name: 'novel',
    description:
      '长篇写作只读工具：查阅工程状态/设定/人物/大纲/伏笔/全书检索/规则一致性检查，以及按预算组装单章写作上下文包（context_pack）。' +
      '写章前必须先 status + context_pack，不要凭对话记忆编造设定。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...READ_ACTIONS], description: '要执行的查询动作（projects 列出当前工作目录全部小说工程）' },
        book: { type: 'string', description: '多部作品时指定目标书名（可选，自动匹配对应子目录）' },
        dir: { type: 'string', description: '多部作品时指定相对工程目录，如 novel/书名（可选）' },
        topic: { type: 'string', description: 'bible 的主题名（world/power-system/factions/glossary/rules）' },
        keyword: { type: 'string', description: 'bible 或 search 的搜索关键词/正则' },
        name: { type: 'string', description: 'character 的人物 id、名字或别名（留空列出全部人物）' },
        scope: { type: 'string', enum: ['master', 'volume', 'chapter'], description: 'outline 的范围' },
        volume: { type: 'string', description: '卷号，如 v01（outline/threads 可选）' },
        chapter: { type: 'integer', description: '章节号（context_pack / chapter_read / outline(chapter) / check 使用）' },
        budget: { type: 'integer', description: 'context_pack 的 token 预算（默认读插件配置，通常 24000）' },
        offset: { type: 'integer', description: 'chapter_read 起始行号（1 起）' },
        limit: { type: 'integer', description: 'chapter_read 最大行数' },
        status_filter: { type: 'string', enum: ['all', 'open', 'advanced', 'closed'], description: 'threads 状态过滤' },
        mode: { type: 'string', enum: ['auto', 'exact', 'fuzzy'], description: 'search 检索模式：auto（默认，精确未命中自动回落 FTS5 模糊）/ exact / fuzzy' },
        max_results: { type: 'integer', description: 'search 最大返回条数，默认 50' },
      },
      required: ['action'],
    },
    permission: 'read',
    trusted: true,
    run: async (_ctx, args) => {
      const st = getCfg()
      if (!st?.enabled) return disabledOutcome()
      const action = needString(args, 'action')
      if (action === 'projects') {
        const list = await discoverNovelProjects(opts.root, baseSubDir())
        if (!list.length) {
          return {
            content: '当前工作目录尚未初始化任何小说工程。可用 novel_write(action="init", title="书名") 立项新书（支持同目录多部并行）。',
            exitCode: 0,
          }
        }
        const lines = list.map(
          (p, i) =>
            `${i + 1}. 《${p.title}》 · dir="${p.relDir}" · ${p.chapterCount} 章 · ${p.totalWords.toLocaleString()} 字` +
            (p.currentVolume ? ` · ${p.currentVolume}` : ''),
        )
        return {
          content: `当前工作目录共有 ${list.length} 部小说工程（后续调用可传 book="书名" 或 dir="相对目录" 精准指定）：\n${lines.join('\n')}`,
          exitCode: 0,
        }
      }
      const novelDir = resolveTargetDir(args)

      try {
        if (action === 'status') {
          const rep = await getNovelStatus(novelDir)
          if (!rep.exists || !rep.meta) {
            return {
              content: `当前目录尚未初始化小说工程（${novelDir}）。可先用 novel_write(action=init, title="书名") 创建骨架。`,
              exitCode: 0,
            }
          }
          const pct = rep.meta.targetWords > 0 ? ((rep.totalWords / rep.meta.targetWords) * 100).toFixed(2) : '0'
          const overdue = rep.overdueThreads.length
            ? `\n- ⚠ 当前卷待收伏笔：${rep.overdueThreads.map((t) => `${t.id}(${t.title})`).join('、')}`
            : ''
          const styleKey = rep.meta.genreStyle ?? detectGenreStyle(rep.meta.genre)
          const trendIcon = rep.quality?.trend === 'up' ? '↑' : rep.quality?.trend === 'down' ? '↓' : '→'
          const qualityLine = rep.quality
            ? `\n- 审校质量：已评 ${rep.quality.count} 章 · 均分 ${rep.quality.avg} · 趋势 ${trendIcon}` +
              (rep.quality.latest ? `（最新 ${rep.quality.latest.chapter}: ${rep.quality.latest.score}/${rep.quality.latest.maxScore}）` : '')
            : ''
          const recent = rep.chapters
            .slice(-5)
            .map((c) => `  - ${c.id} [${c.status}] 《${c.title}》（${c.words} 字）`)
            .join('\n')
          return {
            content:
              `《${rep.meta.title}》(${rep.meta.genre.join('/')} · ${GENRE_STYLE_LABELS[styleKey]}) · 工程目录：${novelDir}\n` +
              `- 进度：${rep.meta.currentVolume} 第 ${rep.meta.currentChapter} 章 · 共 ${rep.chapterCount} 章（已提交 ${rep.committedCount}）\n` +
              `- 字数：${rep.totalWords.toLocaleString()} / ${rep.meta.targetWords.toLocaleString()}（${pct}%）\n` +
              `- 人物：${rep.characters.length} 位 · 伏笔：未收 ${rep.openThreads} / 共 ${rep.threads.length}${overdue}${qualityLine}` +
              (recent ? `\n- 最近章节：\n${recent}` : ''),
            exitCode: 0,
          }
        }

        if (action === 'bible') {
          const out = await readBible(novelDir, { topic: optString(args, 'topic'), keyword: optString(args, 'keyword') })
          return { content: out, exitCode: 0 }
        }

        if (action === 'character') {
          const out = await readCharacter(novelDir, optString(args, 'name'))
          return { content: out, exitCode: 0 }
        }

        if (action === 'character_track') {
          const name = needString(args, 'name')
          const out = await trackCharacter(novelDir, name)
          return { content: out, exitCode: 0 }
        }

        if (action === 'outline') {
          const scopeRaw = optString(args, 'scope') ?? 'master'
          const scope = scopeRaw === 'volume' || scopeRaw === 'chapter' ? scopeRaw : 'master'
          const out = await readOutline(novelDir, {
            scope,
            volume: optString(args, 'volume'),
            chapter: optNumber(args, 'chapter'),
          })
          return { content: out, exitCode: 0 }
        }

        if (action === 'context_pack') {
          const ch = optNumber(args, 'chapter')
          if (!ch) return { content: 'context_pack 必须传 chapter（章节号）', exitCode: 2 }
          const cfgBudget = Number(st.config.packBudget) || 24_000
          const budget = optNumber(args, 'budget') ?? cfgBudget
          const out = await buildContextPack(novelDir, { chapter: ch, budgetTokens: budget })
          return { content: out, exitCode: 0 }
        }

        if (action === 'chapter_read') {
          const ch = optNumber(args, 'chapter')
          if (!ch) return { content: 'chapter_read 必须传 chapter（章节号）', exitCode: 2 }
          const out = await readChapter(novelDir, ch, {
            offset: optNumber(args, 'offset'),
            limit: optNumber(args, 'limit'),
          })
          return { content: out, exitCode: 0 }
        }

        if (action === 'threads') {
          const rep = await getNovelStatus(novelDir)
          if (!rep.exists) return { content: '尚未初始化小说工程', exitCode: 1 }
          const filter = optString(args, 'status_filter') ?? 'all'
          const vol = optString(args, 'volume')
          const list = rep.threads.filter((t) => {
            if (filter !== 'all' && t.status !== filter) return false
            if (vol && t.plannedCloseAt !== vol) return false
            return true
          })
          if (!list.length) return { content: '没有符合条件的伏笔记录。', exitCode: 0 }
          const lines = list.map(
            (t) =>
              `- [${t.id}][${t.status}][${t.kind}] ${t.title}（埋于 ${t.openedAt}${t.plannedCloseAt ? `，计划 ${t.plannedCloseAt} 收` : ''}${t.closedAt ? `，已于 ${t.closedAt} 收回` : ''}）` +
              (t.notes.length ? `\n  最近备注：${t.notes[t.notes.length - 1]}` : ''),
          )
          return { content: `伏笔台账（${list.length} 条）：\n${lines.join('\n')}`, exitCode: 0 }
        }

        if (action === 'search') {
          const kw = needString(args, 'keyword')
          const rawMode = optString(args, 'mode')
          const mode = rawMode === 'exact' || rawMode === 'fuzzy' ? rawMode : 'auto'
          const out = await searchNovel(novelDir, kw, optNumber(args, 'max_results') ?? 50, { mode })
          return { content: out, exitCode: 0 }
        }

        if (action === 'check') {
          const ch = optNumber(args, 'chapter')
          const { checked, issues } = await checkAllChapters(novelDir, ch ? { chapter: ch } : { limit: 10 })
          if (!checked) return { content: '没有可检查的章节。', exitCode: 0 }
          return { content: formatIssues(issues), exitCode: issues.some((i) => i.level === 'error') ? 1 : 0 }
        }

        if (action === 'quality') {
          return { content: await readQualityReport(novelDir), exitCode: 0 }
        }

        if (action === 'review_guide') {
          const meta = await readMeta(novelDir)
          const styleKey = meta?.genreStyle ?? detectGenreStyle(meta?.genre, st.config.genreStyle)
          const out = buildReviewGuide({
            genreStyle: styleKey,
            reviewerModel: st.config.reviewerModel?.trim() || undefined,
            chapter: optNumber(args, 'chapter'),
          })
          return { content: out, exitCode: 0 }
        }

        if (action === 'stats') {
          return { content: await statsNovel(novelDir), exitCode: 0 }
        }

        return { content: `未知 action：${action}`, exitCode: 2 }
      } catch (e) {
        return { content: `novel(${action}) 失败：${(e as Error).message}`, exitCode: 1 }
      }
    },
  }

  const writeTool: Tool = {
    name: 'novel_write',
    description:
      '长篇写作写入工具：初始化工程(init)、更新设定/人物/大纲、写入章节草稿(chapter_write)、提交章节并更新结构化记忆(chapter_commit)、导出全书(export)与重建索引(reindex)。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...WRITE_ACTIONS], description: '要执行的写入动作' },
        book: { type: 'string', description: '多部作品时指定目标书名（可选，自动匹配对应工程目录）' },
        dir: { type: 'string', description: '多部作品时指定相对工程目录，如 novel/书名（init 时若默认目录已有书会自动建子目录）' },
        title: { type: 'string', description: 'init 的书名，或 chapter_write 的章节标题' },
        genre: { type: 'array', items: { type: 'string' }, description: 'init 的小说类型列表' },
        genre_style: {
          type: 'string',
          enum: [...NOVEL_GENRE_STYLES],
          description: 'init 的流派写作风格（general/lowkey/reversal/farming/epic/daily），留空自动按类型推断',
        },
        pov: { type: 'string', description: '视角（如 third-limited / first）' },
        target_words: { type: 'integer', description: 'init 的全书目标字数' },
        chapter_words: { type: 'integer', description: 'init 的每章目标字数' },
        taboo: { type: 'array', items: { type: 'string' }, description: 'init 的禁忌词列表' },
        audience: { type: 'string', description: 'init 的受众（男频/女频等）' },
        topic: { type: 'string', description: 'bible_update 的设定名（world/power-system/factions/glossary/rules）' },
        content: { type: 'string', description: '要写入的 Markdown 正文内容' },
        id: { type: 'string', description: 'character_update 的人物 id（英文/拼音，如 lin-feng）' },
        name: { type: 'string', description: 'character_update 的人物标准名' },
        aliases: { type: 'array', items: { type: 'string' }, description: 'character_update 的别名列表' },
        faction: { type: 'string', description: 'character_update 的阵营' },
        importance: { type: 'string', enum: ['main', 'supporting', 'minor'], description: 'character_update 的重要度' },
        initial_state: { type: 'object', description: 'character_update 的初始动态状态（status/realm/location/items）' },
        scope: { type: 'string', enum: ['master', 'volume', 'chapter'], description: 'outline_update 的大纲范围' },
        volume: { type: 'string', description: '卷号（如 v01）' },
        chapter: { type: 'integer', description: '章节号' },
        story_time: { type: 'string', description: '故事内时间点' },
        status: { type: 'string', enum: ['draft', 'reviewed'], description: 'chapter_write 章节状态' },
        summary: { type: 'string', description: 'chapter_commit 的 120 字以内剧情摘要' },
        events: { type: 'array', items: { type: 'string' }, description: 'chapter_commit 的关键事件列表' },
        characters: { type: 'array', items: { type: 'string' }, description: 'chapter_commit 的出场人物 id 列表' },
        state_changes: {
          type: 'array',
          description: 'chapter_commit 的人物状态变化列表（必须使用 who + field 结构，支持道具增删、境界/位置/关系更新）',
          items: {
            type: 'object',
            properties: {
              who: { type: 'string', description: '角色 id 或标准名（必填，如 lu-zhao）' },
              field: {
                type: 'string',
                description: '变更字段：status / realm / publicRealm / location / items / relations / notes',
              },
              from: { type: 'string', description: '变更前的值（可选）' },
              to: { type: 'string', description: '变更后的值（status/realm/publicRealm/location/relations/notes 使用）' },
              add: { type: 'array', items: { type: 'string' }, description: 'field=items 时新增道具列表' },
              remove: { type: 'array', items: { type: 'string' }, description: 'field=items 时失去/移交道具列表' },
              target: { type: 'string', description: 'field=relations 时的关系对象 id 或名字' },
            },
            required: ['who', 'field'],
          },
        },
        new_facts: { type: 'array', items: { type: 'string' }, description: 'chapter_commit 的新设定事实/关键数值/时间节点（会自动注入后续章节上下文台账）' },
        threads: {
          type: 'object',
          description: 'chapter_commit 的伏笔变化 { opened, advanced, closed }；opened 推荐传 { id:"T001", title:"...", kind:"foreshadow", plannedCloseAt:"v01" } 或简洁标题（自动分配短 ID）',
          properties: {
            opened: { type: 'array', description: '本章新埋伏笔（对象或字符串）' },
            advanced: { type: 'array', items: { type: 'string' }, description: '本章推进的已有伏笔 id 或标题' },
            closed: { type: 'array', items: { type: 'string' }, description: '本章收回的已有伏笔 id 或标题' },
          },
        },
        hook: { type: 'string', description: 'chapter_commit 的章末钩子' },
        force: { type: 'boolean', description: 'chapter_commit 强制忽略非致命校验错误' },
        score: { type: 'number', description: 'quality_record 的审校总分（默认满分 40）' },
        max_score: { type: 'integer', description: 'quality_record 的满分，默认 40' },
        high_issues: { type: 'integer', description: 'quality_record 的高危/P0 问题数量，默认 0' },
        review_summary: { type: 'string', description: 'quality_record 的一句话审校结论或亮点' },
        old_text: { type: 'string', description: 'batch_replace 要替换的原文（或正则）' },
        new_text: { type: 'string', description: 'batch_replace 替换后的新文本' },
        from_chapter: { type: 'integer', description: 'batch_replace 起始章节号（可选）' },
        to_chapter: { type: 'integer', description: 'batch_replace 结束章节号（可选）' },
        regex: { type: 'boolean', description: 'batch_replace 是否按正则替换，默认 false' },
        dry_run: { type: 'boolean', description: 'batch_replace 仅预览命中统计不写盘，默认 false' },
        format: { type: 'string', enum: ['md', 'txt'], description: 'export 导出格式，默认 md' },
      },
      required: ['action'],
    },
    permission: 'write',
    trusted: true,
    targets: (args) => {
      try {
        const action = String(args.action ?? '')
        const novelDir = resolveTargetDir(args, action === 'init' && typeof args.title === 'string' ? args.title : undefined)
        if (action === 'bible_update' && typeof args.topic === 'string') {
          return [safeNovelPath(novelDir, 'bible', `${sanitizeId(args.topic.replace(/\.md$/i, ''), 'topic')}.md`)]
        }
        if (action === 'character_update' && typeof args.id === 'string') {
          return [
            safeNovelPath(novelDir, 'characters', `${sanitizeId(args.id, 'id')}.md`),
            join(novelDir, 'characters/_index.json'),
            join(novelDir, 'memory/state.json'),
          ]
        }
        if (action === 'outline_update') {
          const scope = String(args.scope ?? 'master')
          if (scope === 'master') return [join(novelDir, 'outline/master.md')]
          if (scope === 'volume') return [safeNovelPath(novelDir, 'outline/volumes', `${sanitizeVolume(String(args.volume ?? 'v01'))}.md`)]
          if (scope === 'chapter' && args.chapter) {
            return [safeNovelPath(novelDir, 'outline/chapters', `${formatChapterId(parseChapterNum(args.chapter as number))}.plan.md`)]
          }
        }
        if (action === 'chapter_write' && args.chapter) {
          const vol = sanitizeVolume(typeof args.volume === 'string' ? args.volume : 'v01')
          return [safeNovelPath(novelDir, 'chapters', vol, `${formatChapterId(parseChapterNum(args.chapter as number))}.md`)]
        }
        if (action === 'chapter_commit' && args.chapter) {
          const cid = formatChapterId(parseChapterNum(args.chapter as number))
          return [
            join(novelDir, 'novel.json'),
            join(novelDir, 'memory/summaries', `${cid}.json`),
            join(novelDir, 'memory/state.json'),
            join(novelDir, 'memory/threads.json'),
            join(novelDir, 'memory/timeline.json'),
          ]
        }
      } catch {
        /* 路径参数非法时交由 run 报错 */
      }
      return []
    },
    dangerOf: (args) => {
      try {
        const action = String(args.action ?? '')
        const novelDir = resolveTargetDir(args)
        if (action === 'bible_update' && String(args.topic ?? '').replace(/\.md$/i, '') === 'rules') {
          return { why: '修改小说硬设定（bible/rules.md）可能影响全书一致性，需要作者逐条确认', match: 'bible/rules.md' }
        }
        if (action === 'chapter_write' && args.chapter) {
          const cid = formatChapterId(parseChapterNum(args.chapter as number))
          const vol = sanitizeVolume(typeof args.volume === 'string' ? args.volume : 'v01')
          const p = safeNovelPath(novelDir, 'chapters', vol, `${cid}.md`)
          if (existsSync(p)) {
            const { fm } = parseFrontmatter(readFileSync(p, 'utf8'))
            if (fm.status === 'committed') {
              return { why: `覆盖已提交章节 ${cid}（status=committed），请确认是否重写`, match: `${cid} committed` }
            }
          }
        }
        if (action === 'chapter_commit' && Array.isArray(args.state_changes)) {
          const lethal = (args.state_changes as StateChange[]).find(
            (sc) => sc?.field === 'status' && /^(dead|已死|身亡|陨落)$/i.test(String(sc.to ?? '').trim()),
          )
          if (lethal) {
            return { why: `提交章节包含角色死亡变更（${lethal.who} → ${lethal.to}），请作者确认`, match: `${lethal.who} dead` }
          }
        }
        if (action === 'batch_replace' && args.dry_run !== true) {
          return {
            why: `跨章节批量替换正文（${String(args.old_text ?? '').slice(0, 30)} → ${String(args.new_text ?? '').slice(0, 30)}），将自动备份后修改多章`,
            match: 'batch_replace',
          }
        }
      } catch {
        /* ignore */
      }
      return null
    },
    previewOf: async (args): Promise<DiffPreview | null> => {
      try {
        const action = String(args.action ?? '')
        const novelDir = resolveTargetDir(args)
        const content = typeof args.content === 'string' ? args.content : ''
        if (!content) return null
        let targetPath = ''
        if (action === 'bible_update' && typeof args.topic === 'string') {
          targetPath = safeNovelPath(novelDir, 'bible', `${sanitizeId(args.topic.replace(/\.md$/i, ''), 'topic')}.md`)
        } else if (action === 'character_update' && typeof args.id === 'string') {
          targetPath = safeNovelPath(novelDir, 'characters', `${sanitizeId(args.id, 'id')}.md`)
        } else if (action === 'outline_update') {
          const scope = String(args.scope ?? 'master')
          if (scope === 'master') targetPath = join(novelDir, 'outline/master.md')
          else if (scope === 'volume') targetPath = safeNovelPath(novelDir, 'outline/volumes', `${sanitizeVolume(String(args.volume ?? 'v01'))}.md`)
          else if (scope === 'chapter' && args.chapter) {
            targetPath = safeNovelPath(novelDir, 'outline/chapters', `${formatChapterId(parseChapterNum(args.chapter as number))}.plan.md`)
          }
        } else if (action === 'chapter_write' && args.chapter) {
          const vol = sanitizeVolume(typeof args.volume === 'string' ? args.volume : 'v01')
          targetPath = safeNovelPath(novelDir, 'chapters', vol, `${formatChapterId(parseChapterNum(args.chapter as number))}.md`)
        }
        if (!targetPath) return null
        const created = !existsSync(targetPath)
        const before = created ? '' : readFileSync(targetPath, 'utf8')
        const rel = relative(opts.root, targetPath).replace(/\\/g, '/')
        const diff = unifiedDiff(before, `${content.trimEnd()}\n`, { path: rel })
        return { ...diff, path: rel, created }
      } catch {
        return null
      }
    },
    run: async (_ctx, args) => {
      const st = getCfg()
      if (!st?.enabled) return disabledOutcome()
      const action = needString(args, 'action')
      const novelDir = resolveTargetDir(args, action === 'init' && typeof args.title === 'string' ? args.title : undefined)

      try {
        if (action === 'init') {
          const title = needString(args, 'title')
          const cfgWords = Number(st.config.chapterWords) || 3000
          const meta = await initNovel(novelDir, {
            title,
            genre: asStringArray(args.genre),
            genreStyle: optString(args, 'genre_style') ?? st.config.genreStyle,
            pov: optString(args, 'pov'),
            targetWords: optNumber(args, 'target_words'),
            chapterTarget: optNumber(args, 'chapter_words') ?? cfgWords,
            taboo: asStringArray(args.taboo),
            audience: optString(args, 'audience'),
          })
          const relDir = relative(opts.root, novelDir).replace(/\\/g, '/') || '.'
          return {
            content:
              `已初始化小说工程《${meta.title}》于 ${novelDir}（dir="${relDir}"）\n` +
              `- 流派风格：${GENRE_STYLE_LABELS[meta.genreStyle ?? 'general']}（${meta.genreStyle ?? 'general'}）\n` +
              `- 每章字数区间：${meta.chapterWords.min}~${meta.chapterWords.max}（目标 ${meta.chapterWords.target}）\n` +
              `- 多部并行提示：后续读写本书可传 book="${meta.title}" 或 dir="${relDir}"。\n` +
              `- 下一步：补充 bible/ 设定、characters/ 人物卡与 outline/ 大纲。`,
            exitCode: 0,
          }
        }

        if (action === 'bible_update') {
          const topic = needString(args, 'topic')
          const content = needString(args, 'content')
          const p = await updateBible(novelDir, topic, content)
          return { content: `已更新设定：${p}`, exitCode: 0 }
        }

        if (action === 'character_update') {
          const id = needString(args, 'id')
          const name = needString(args, 'name')
          const content = needString(args, 'content')
          const impRaw = optString(args, 'importance')
          const importance = impRaw === 'main' || impRaw === 'minor' ? impRaw : 'supporting'
          const p = await updateCharacter(novelDir, {
            id,
            name,
            aliases: asStringArray(args.aliases),
            faction: optString(args, 'faction'),
            importance,
            content,
            initialState: (args.initial_state as CharacterLiveState | undefined) ?? undefined,
          })
          return { content: `已更新人物卡：${name} (${id}) → ${p}`, exitCode: 0 }
        }

        if (action === 'outline_update') {
          const scopeRaw = needString(args, 'scope')
          const scope = scopeRaw === 'volume' || scopeRaw === 'chapter' ? scopeRaw : 'master'
          const content = needString(args, 'content')
          const p = await updateOutline(novelDir, {
            scope,
            volume: optString(args, 'volume'),
            chapter: optNumber(args, 'chapter'),
            content,
          })
          return { content: `已更新大纲（${scope}）：${p}`, exitCode: 0 }
        }

        if (action === 'chapter_write') {
          const chapter = optNumber(args, 'chapter')
          if (!chapter) return { content: 'chapter_write 必须传 chapter（章节号）', exitCode: 2 }
          const title = needString(args, 'title')
          const content = needString(args, 'content')
          const statusRaw = optString(args, 'status')
          const res = await writeChapter(novelDir, {
            chapter,
            volume: optString(args, 'volume'),
            title,
            content,
            pov: optString(args, 'pov'),
            storyTime: optString(args, 'story_time'),
            status: statusRaw === 'reviewed' ? 'reviewed' : 'draft',
          })
          const isBilingualIssue = res.issues.some((it) => it.rule.startsWith('bilingual-'))
          const mustFix = res.issues.some((it) => it.level === 'error' || it.level === 'warn' || it.rule === 'ai-cliche' || it.rule === 'local-repeat')
          const fixHint = mustFix
            ? isBilingualIssue
              ? '\n[提交前必做] 检测到上述双语精读体例问题（缺译文 / 词条不足 / 音标残留），请按三层对照格式修正后重新调用 chapter_write 验证再 chapter_commit。'
              : '\n[提交前必做] 检测到上述规则、拼接重复或节奏问题（含 ai-cliche / local-repeat），请先针对对应段落局部改写并通读前后衔接，重新调用 chapter_write 验证消除后再 chapter_commit。'
            : ''
          return {
            content: `已写入章节草稿 ${res.id}《${title}》（${res.words} 字）→ ${res.path}\n${formatIssues(res.issues)}${fixHint}`,
            exitCode: 0,
          }
        }

        if (action === 'chapter_commit') {
          const chapter = optNumber(args, 'chapter')
          if (!chapter) return { content: 'chapter_commit 必须传 chapter（章节号）', exitCode: 2 }
          const summary = needString(args, 'summary')
          const res = await commitChapter(novelDir, {
            chapter,
            summary,
            events: asStringArray(args.events),
            characters: asStringArray(args.characters),
            stateChanges: Array.isArray(args.state_changes) ? (args.state_changes as StateChange[]) : undefined,
            newFacts: asStringArray(args.new_facts),
            threads: (args.threads as ChapterSummary['threads'] | undefined) ?? undefined,
            hook: optString(args, 'hook'),
            storyTime: optString(args, 'story_time'),
            force: args.force === true,
          })
          if (!res.committed) {
            return {
              content: `章节 ${res.id} 提交被规则检查拦截（请先修正以下 ERROR 或传 force=true）：\n${formatIssues(res.issues)}`,
              exitCode: 1,
            }
          }
          const meta = await readMeta(novelDir)
          return {
            content:
              `已提交章节 ${res.id}（${res.words} 字），已同步摘要、人物状态、伏笔台账与实体索引。当前进度：${meta?.currentVolume ?? 'v01'} 第 ${meta?.currentChapter ?? chapter} 章。\n` +
              formatIssues(res.issues),
            exitCode: 0,
          }
        }

        if (action === 'quality_record') {
          const chapter = optNumber(args, 'chapter')
          if (!chapter) return { content: 'quality_record 必须传 chapter（章节号）', exitCode: 2 }
          const score = optNumber(args, 'score')
          if (score === undefined) return { content: 'quality_record 必须传 score（审校分数）', exitCode: 2 }
          const res = await recordQuality(novelDir, {
            chapter,
            score,
            maxScore: optNumber(args, 'max_score'),
            highIssues: optNumber(args, 'high_issues'),
            summary: optString(args, 'review_summary'),
          })
          return {
            content:
              `已记录 ${res.record.chapter} 审校评分：${res.record.score}/${res.record.maxScore}（${res.record.passed ? '达标' : '需修改'}，高危:${res.record.highIssues}）；` +
              `全书已评 ${res.total} 章，均分 ${res.avg}。`,
            exitCode: 0,
          }
        }

        if (action === 'batch_replace') {
          const oldText = needString(args, 'old_text')
          const newText = typeof args.new_text === 'string' ? args.new_text : String(args.new_text ?? '')
          const res = await batchReplaceChapters(novelDir, {
            oldText,
            newText,
            fromChapter: optNumber(args, 'from_chapter'),
            toChapter: optNumber(args, 'to_chapter'),
            regex: args.regex === true,
            dryRun: args.dry_run === true,
          })
          if (!res.modifiedChapters) {
            return { content: `扫描 ${res.scanned} 章，未找到匹配「${oldText}」的内容。`, exitCode: 0 }
          }
          const lines = res.details.map((d) => `- ${d.id}《${d.title}》：${d.count} 处`).join('\n')
          return {
            content:
              `${res.dryRun ? '[预览模式，未写盘] ' : ''}共扫描 ${res.scanned} 章，命中 ${res.modifiedChapters} 章共 ${res.totalReplacements} 处` +
              (res.backupDir ? `（已备份至 ${res.backupDir} 并重建索引）` : '') +
              `：\n${lines}`,
            exitCode: 0,
          }
        }

        if (action === 'export') {
          const fmt = optString(args, 'format') === 'txt' ? 'txt' : 'md'
          const res = await exportNovel(novelDir, fmt)
          return {
            content: `已导出全书（共 ${res.chapters} 章 / ${res.words.toLocaleString()} 字）→ ${res.path}`,
            exitCode: 0,
          }
        }

        if (action === 'reindex') {
          await resetIndex(novelDir)
          const res = await reindexNovel(novelDir)
          return {
            content: `索引重建完成：扫描 ${res.chapters} 章，建立 ${res.entities} 个实体索引与 ${res.ftsDocs} 条 FTS5 全文检索块。`,
            exitCode: 0,
          }
        }

        return { content: `未知 action：${action}`, exitCode: 2 }
      } catch (e) {
        return { content: `novel_write(${action}) 失败：${(e as Error).message}`, exitCode: 1 }
      }
    },
  }

  return [readTool, writeTool]
}
