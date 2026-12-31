# 中英双语逐句精读（bilingual-novel，内置于「长篇写作」插件）

把一本中文书（每行一段的 txt 章节）做成「中文原句 → 英文译文 → 词汇精解」三层对照精读工程：
典型任务是把一本书的某一章翻成中英对照，并逐句拆解单词与词组。

触发词：`中英双语` / `双语精读` / `逐句翻译` / `逐句对照` / `词汇精解` / `单词词组详解` / `bilingual` / `bilingual-novel`。

本指南与助手脚本均随「长篇写作（`novel`）」插件内置并自动物化到技能目录 `<skill-directory>`（默认 `<dataDir>\skills\novel\`，例如 `C:\Users\<用户名>\.packleader\skills\novel\`）：
- `split_source.mjs` — 把源 txt 切成句子清单（`[段号-句序] 句子`），Node.js 零依赖
- `verify_bilingual.mjs` — 校验「句块数 / 中文逐句一致 / 每块有译文 / 每块词条 ≥2」，Node.js 零依赖

## 一、三条铁律（先看）

1. **中文原句一字不改**：不润色、不扩写、不删句、不改标点。只去掉行首全角空格缩进（`　`）。
2. **一句中文 = 一句英文**：不合并、不拆散。中文按句末标点 `。！？` 切句。
3. **逐句三层**：中文原句 → `> ` 英文译文 → `**词汇精解**` 词条列表。每句都要有自己的词条。

## 二、路径与命名约定

| 项 | 约定 |
|---|---|
| 源文 | `<dataDir>\books\<book-id>\chapters\cNNNN.txt` 或用户指定的本地 txt；每行一段，首行 `# 第X章 标题` |
| 工程目录 | 当前工作目录（或 `novel` 插件配置的子目录；支持同目录多部并行 `book` / `dir`） |
| 章节文件 | `chapters/v01/cNNNN.md` |
| 章节编号 | 若源书前有前置文件（如 c0001/c0002 是序/引，正文从 c0003 起），则 **源文件号 − 2**（c0003.txt ↔ c0001.md） |

> **开工前先确认**：源目录里第一个正文章节文件是哪个、用户说的「第一章」指哪个文件，再定编号基准。
> ⚠️ **章节文件必须叫 `cNNNN.md`**（如 `c0001.md`）。叫 `chapter-001.md` 时 `novel_write(action=reindex)` 会「扫描 0 章」，插件认不出来。

## 三、首次建工程（一次性）

```js
novel_write({
  action: 'init',
  title: '…中英双语精读',
  genre: ['历史', '双语学习', '精读'],
  chapter_words: 12000,
  target_words: 600000,
  audience: '中文读者学英语',
})
```

然后补齐这些文件（**必须**，否则插件按通用网文规则报一堆误报）：

| 文件 | 内容 |
|---|---|
| `bible/rules.md` | 硬体例（见第四节），并声明「通用网文规则对本书不适用」 |
| `style/guide.md` | 划掉「严禁连续 ≥4 段无对话旁白」，注明以 `rules.md` 为准 |
| `bible/world.md` | 时代背景 / 地理 / 社会结构 / 信仰 |
| `bible/glossary.md` | 人名、地名、制度词中英对照表（全书统一口径） |
| `outline/master.md` | 总纲 + 体例硬约束 |
| `outline/volumes/v01.md` | 卷纲 + 章节映射表 |
| `outline/chapters/cNNNN.plan.md` | 章纲（`outline_update scope=chapter` 生成） |

## 四、硬体例（逐句三层）

**正文里不出现任何序号**（不写 `### §N`、不写 `#### N-M`、不写「第 3 句」之类标记），三层一组直接排列：

```markdown
<中文原句，一字不改>

> <English translation of THIS sentence only>

**词汇精解**

- **word**（w-o-r-d） *词性* 释义 ｜ 词根词缀/搭配辨析
- **phrase** — 短语释义 ｜ 用法提示

---
```

- 一句中文只配 **一句** 英文，不得把两句中文并成一条译文，也不得把一句中文拆成两条。
- 句与句之间空一行即可；原段落之间可用 `---` 分隔（纯排版，可省）。
- 原文一句成段时照样是「中文 → 英文 → 词汇精解」三层，不加任何编号。
- 中文标点照抄（。！？「」“”），不增删字符。
- 文件头可放：`# 第X章 标题 · English` + 一行体例说明 blockquote，但不要改正文段落。
- 句数/逐句一致仍由 `verify_bilingual.mjs` 按顺序逐句对齐比对，所以**顺序与句数必须与源文完全一致**，不能漏句或调序（漏句会导致后面全部错位）。

## 五、切句规则

1. 按句末标点 `。！？` 切；**句末标点后紧跟的引号/括号（`”` `’` `」` `』` `）`）一并归入本句**。
2. `【和尚的生涯】` 这类原文小标题：**单独成一块**（照样不加编号），译文用方括号 `[The Life of a Monk]`，词汇精解 2~3 条即可。
3. 切完先用 `<skill-directory>\split_source.mjs` 出句子清单数句子数，确认后再动笔：

```powershell
node "<skill-directory>\split_source.mjs" "<源txt>" > "<workdir>\.tmp_sent.txt"
```
输出形如 `[1-1] 元至正四年（公元1344年）到来了……`，一行一句。

## 六、翻译规则

- **完整覆盖**本句所有信息点，不省略、不缩写、不合并句子。
- 人名/地名/年号/制度词：**统一译名，写进 `bible/glossary.md`**，全书一律沿用，不得另译。
- 语气贴近原文：**保留黑色幽默、反讽、作者插话**。
- 引文骈句用分号对仗保留；成语优先意译，必要时在词条里补字面义。
- 时间/数字/官职前后一致（同一人物同一译名贯穿全章）。

## 七、词汇精解规则

- 每句 **2~5 条**（长句/生词密可到 6 条），只挑**本句**出现的词、短语、固定搭配。
- 不挑通篇都会的词（a / the / of / is…）。
- 排序：**实词优先 → 短语 → 语法点**。
- 单条格式：`- **word**（w-o-r-d） *词性* 释义 ｜ 词根词缀/搭配辨析`
  - **不要出现音标 `/.../`**，改为括号内的**单词拼写**（逐字母用 `-` 连接，例如 `**kinship**（k-i-n-s-h-i-p）`），方便记忆拼写与语音朗读；词性用 `*n.*` `*v.*` `*adj.*` `*adv.*`
  - 词根/易混词/搭配提醒用 `｜` 隔开，**写在同一行**，不另起段。
- **同一词条只在首次出现处讲透**；后文复现写「见前文」交叉引用（**不要写「见 N-M」编号**），不重复讲。
- 句子没有生词时，可给短语或语法点（如「only + 状语置句首 主句倒装」）。

## 八、校验（每章必做）

```powershell
node "<skill-directory>\verify_bilingual.mjs" "<源txt>" "<章节md>"
```

通过标准（全部满足才算完）：

| 检查项 | 标准 |
|---|---|
| 句块数 | = 源文切分句数 |
| 中文逐句比对 | **0 差异**（逐字一致） |
| 英文译文 | 每块一条，无空块 |
| 词汇精解 | 每块 ≥2 条 |

脚本自动识别两种写法：**有编号（旧 `### §N` / `#### N-M`）** 与 **无编号（新，正文无序号）**，老章节不用改。

## 九、落盘与提交

```js
novel_write({ action: 'reindex' })            // 必须，让插件扫到新章节文件
novel_write({ action: 'chapter_commit', chapter: N,
  summary: '…120 字内…', events: [...], characters: ['zhu-chongba', ...],
  state_changes: [{ who: 'zhu-chongba', field: 'notes', to: '…' }],
  new_facts: ['体例：一句中文 → 一句英文译文 → 词汇精解'],
  threads: { opened: [{ id: 'T001', title: '…', plannedCloseAt: 'v01' }], advanced: [], closed: [] },
  hook: '…' })
```

- 首次建工程还需 `character_update`（**必填 `content` 参数**）登记出场人物：`id / name / aliases / importance / content`。
- 章纲：`novel_write({ action: 'outline_update', scope: 'chapter', volume: 'v01', chapter: N, story_time, content })`。

## 十、踩坑清单

| 现象 | 原因 | 处理 |
|---|---|---|
| `reindex` 扫描 **0 章** | 文件叫 `chapter-001.md` | 改名 `c0001.md` |
| `chapter_commit` 后 frontmatter `title: "第 1 章"` | 提交时被插件覆写 | 手动改回真实标题 |
| `chapter_commit` 后 frontmatter 多出 `id/volume/status/words` | 插件自动写入 | 保留即可，不要删 |
| `bilingual-missing-en` / `bilingual-vocab-count` / `bilingual-phonetic` | 双语精读独立检查规则（已与通用网文规则完全解耦，不再报 `ai-cliche` / `ending-hook` / `unknown-realm`） | 按提示补齐译文、词条或将音标改为单词拼写 |
| 源文段落带全角空格 `　　` | 源 txt 排版 | 用 `Trim()` 去除，**不要动句内文字** |
| `character_update` 报「content 必填」 | 工具要求 | 补 `content: "# 人物名\n- …"` |
| 大章节一次性写不完 | 太长 | 分 4~5 批 `write` + `edit`（`<!--END-->` 占位） |
| `write` 后 `reindex` 前就 commit | 未索引 | 必须先 `reindex` |

## 十一、推荐工作流（单章）

1. `read` 源 txt → 记下段落数。
2. 运行 `split_source.mjs` 出句子清单 → 确认句数。
3. 若无工程：`novel_write init` + 补 `bible/` `style/` `outline/`。
4. 分批写 `chapters/v01/cNNNN.md`：每批 12~18 句（`write` 首段，后续 `edit` 追加到 `<!--END-->`）。
5. 运行 `verify_bilingual.mjs` → 必须 0 差异。
6. `novel_write reindex` → `chapter_commit` → 再 `reindex`。
7. 手动改回 frontmatter 的 `title`；更新 `outline/chapters/cNNNN.plan.md`。
8. 清理临时文件（`.tmp_*`）：请使用不带 `-Force`/`-Recurse` 的 `Remove-Item .tmp_* -ErrorAction SilentlyContinue`（或用 Node `fs.unlinkSync` 逐个删除），**不要使用 `Remove-Item -Force` / `-Recurse`、`del /f`、`rm -rf`**，避免触发安全确认弹窗打断写作。
