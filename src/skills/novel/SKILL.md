# 长篇写作（novel）

面向长篇小说、连载文章与中英双语逐句精读的工程化写作插件。核心原则：**文件是唯一真相，对话只是工作台**。

## 工程目录

默认位于工作目录 `novel/` 下（可在插件设置修改子目录名）：

- `novel.json`：书名、类型、流派风格（`genreStyle`）、人称、目标字数、每章字数区间、禁忌、当前进度
- `bible/`：`world.md`（世界观）、`power-system.md`（力量体系/境界顺序）、`factions.md`（势力）、`glossary.md`（专有名词与常见错写）、`rules.md`（硬设定）
- `characters/`：`_index.json`（人物别名表）与各人物卡 `<id>.md`
- `outline/`：`master.md`（总纲）、`volumes/v01.md`（卷纲）、`chapters/c0001.plan.md`（章纲）
- `chapters/v01/c0001.md`：章节正文（带 frontmatter）
- `memory/`：章摘要 `summaries/c0001.json`、人物动态状态 `state.json`（支持 `realm` 与 `publicRealm` 双轨）、伏笔台账 `threads.json`、时间线 `timeline.json`、审校评分 `quality.json`
- `style/`：`guide.md`（文风指南与禁用词）、可选 `writing-rules.md`（本书自定义写作规则）与 `samples/`（样章参考）

## 工具分工

### 只读查询：`novel`

| action | 说明 |
| --- | --- |
| `status` | 工程概览：书名、进度、字数、当前卷/章、未收伏笔数与到期伏笔 |
| `bible` | 读取或搜索世界观设定（`topic` / `keyword`） |
| `character` | 读取人物列表或单个人物卡 + 当前动态状态（支持中文名或别名，含真实/对外境界） |
| `character_track` | 零 token 扫描全书正文：输出指定角色的出场章节、境界变化轨迹、疑似倒退与连续缺席提示 |
| `outline` | 读取总纲（`scope=master`）、卷纲（`scope=volume`）或章纲（`scope=chapter`） |
| `context_pack` | **核心**：按预算为第 N 章组装分层上下文包（L0 流派铁律与硬设定 → L1 规划 → L2 近期 → L3 人物状态 → L4 相关伏笔 → L5 检索 → L6 卷摘要） |
| `chapter_read` | 读取指定章节正文（支持 `offset` / `limit`） |
| `threads` | 查询伏笔台账（可按 `status` / `volume` 过滤） |
| `search` | 全书检索：支持精确关键词/正则与 SQLite FTS5 中文模糊检索（`mode=auto/exact/fuzzy`，覆盖正文/摘要/设定） |
| `check` | 确定性规则一致性检查（字数、专有名词错写、死人复活、境界倒退、未定义境界、出戏元词、AI 腔/水段、核心角色失踪、禁忌词、复读、伏笔引用） |
| `quality` | 查看全书章节审校评分明细、均分、达标率与趋势 |
| `review_guide` | 获取贴合本书流派的 4 维 40 分审校清单与 7 维一致性红线（供 `subagent` 审校使用） |
| `stats` | 全书字数统计、各卷进度与人物出场频次 |

### 写入操作：`novel_write`

| action | 说明 |
| --- | --- |
| `init` | 在工作目录初始化小说工程骨架（支持 `genre_style`：general/lowkey/reversal/farming/epic/daily） |
| `bible_update` | 更新设定文档（修改 `rules.md` 硬设定需逐条确认） |
| `character_update` | 新建或更新人物卡，并同步 `_index.json` 别名表 |
| `outline_update` | 写总纲、卷纲或章纲 |
| `chapter_write` | 写入章节草稿，自动统计字数并跑规则检查 |
| `chapter_commit` | 提交章节：写入摘要、更新 `state.json`（含 `realm`/`publicRealm`/`realmHistory`）/`threads.json`/`timeline.json`、推进章节进度、更新实体索引 |
| `quality_record` | 记录本章审校评分与高危问题数到 `memory/quality.json` |
| `batch_replace` | 跨章节安全批量替换（支持 `dry_run` 预览、自动备份至 `.backup/`、重算字数并重建索引） |
| `export` | 导出合并的 Markdown / TXT 全书文件 |
| `reindex` | 重建 `.index/entities.json` 实体倒排索引 |

## 写作纪律

1. **先装包再动笔**：写任何一章前，必须先调用 `novel(action=status)` 与 `novel(action=context_pack, chapter=N)`，严禁凭对话记忆编造设定或人物状态；重点核对 L2 中的「近期已确立事实与数值台账」。
2. **章纲带预算与爽点**：编写 `outline/chapters/cXXXX.plan.md` 时，须写明**场景字数预算**（如 5 场景 × 600 字 = 3000 字，防止初稿偏短）、**本集爽点/阶段收益**（连续压抑不超过 2 章）与**章末钩子**。
3. **一章一审一提交**：正文写完先 `novel_write(action=chapter_write)`；若返回任何 `error`、`warn`、`ai-cliche` 或 `local-repeat`（改稿拼接重复句），**必须先做局部改写并通读前后衔接，重新 `chapter_write` 消除问题**；若开启自动审校，再按 `novel(action=review_guide)` 派 `subagent`（如插件配置了 `reviewerModel` 则显式指定 `model`）做 40 分制审校（≥32 且无 P0 不碰全文，否则只改问题段落），并用 `novel_write(action=quality_record)` 落盘评分；最后 `novel_write(action=chapter_commit)` 提交（存在 P0 高危问题时门禁会自动拦截）。提交时道具转移与状态变更须通过规范的 `state_changes({ who, field, ... })` 落盘。
4. **重大变更先问作者**：总纲、卷纲、硬设定（`rules.md`）、核心人物生死、覆盖已提交章节、跨章批量替换，先征得作者同意。
5. **保持原创**：不得复制他人作品；风格参考仅来自用户自己放入 `style/samples/` 的样章。

## 内置能力：中英双语逐句精读（bilingual-novel）

本插件已内置「中英双语逐句精读」完整体例规范与零依赖 Node.js 校验脚本（随插件自动释放到技能目录 `<skill-directory>`，换新电脑启用本插件即可直接使用）：

- 规范指南：`<skill-directory>/bilingual-guide.md`
- 源文切句脚本：`<skill-directory>/split_source.mjs`（按中文句末标点切句并保留引号完整性）
- 双语校验脚本：`<skill-directory>/verify_bilingual.mjs`（校验句块数、中文逐字 0 差异、每块译文与 ≥2 条词汇精解）

当用户要求做 **中英双语 / 双语精读 / 逐句翻译 / 逐句对照 / 词汇精解 / 单词词组详解** 时，先 `read` 上述 `bilingual-guide.md` 并严格按三层体例（中文原句 → `> 英文译文` → `**词汇精解**`）编写、校验与提交。
