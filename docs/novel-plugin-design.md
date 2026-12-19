# 长篇网文写作插件（novel）设计方案

> 适用版本：PackLeader 2.0 分支（`src/core/skills.ts` 技能插件体系）
> 状态：设计稿，未实现

---

## 1. 目标与边界

### 1.1 要解决的问题

长篇网文（几十万到几百万字、数百章）用通用对话式 Agent 来写，有几个硬伤：

| 痛点 | 表现 | 根因 |
| --- | --- | --- |
| 前后矛盾 | 人名写错、境界倒退、死人复活、道具凭空出现 | 早期章节早已被压缩出上下文 |
| 伏笔烂尾 | 埋的坑忘了填，或者填了没埋过的坑 | 没有伏笔台账 |
| 人物 OOC | 性格、口癖、立场漂移 | 人物设定只存在于早期对话里 |
| 节奏失控 | 水文、爽点稀疏、章末没有钩子 | 缺少章级规划与审校 |
| 风格漂移 | 写到几十章后文风、人称、用词习惯变了 | 风格约束没有每章重新注入 |
| 上下文爆炸 | 一个会话写到后面越来越慢、越来越贵，最后被压缩到失忆 | 把"对话历史"当成了"小说记忆" |

### 1.2 核心设计思想

**文件是唯一真相，对话只是工作台。**

- 小说的所有长期记忆（设定、人物、大纲、章节、摘要、伏笔、时间线）都以 **Markdown / JSON 文件**落在工作目录里，人可以直接打开改，可以进 Git。
- 每写一章，插件按预算从文件里**重新组装一份"上下文包"**交给模型，而不是依赖对话历史。这样第 500 章和第 5 章拿到的上下文质量一样。
- 这与 PackLeader 已有的铁律一致：`session.jsonl` 是会话真相、SQLite 只是投影（见 `src/core/audit.ts` 头注释）。小说工程同理：工程文件是真相，索引只是投影，随时可重建。

### 1.3 不做什么

- 不做在线发布、不对接任何小说平台账号。
- 不内置"洗稿 / 仿写某部具体作品"的能力；风格样本只用用户自己提供的文本。
- 不替代作者的创作决策：大纲、人物、关键剧情转折默认需要用户确认（走 `ask` 工具或审批卡）。

---

## 2. 现有架构中可复用的部分

阅读代码后，可直接复用的能力如下：

| 能力 | 位置 | 在 novel 插件中的用途 |
| --- | --- | --- |
| 技能插件定义 `SkillDef` | `src/core/skills.ts` `SKILL_DEFS` | 注册 `novel` 插件：标题、字段、`contextHint` |
| 技能启停 / 配置持久化 | `config.json` 的 `skills` 字段，`cleanSkills` / `mergeSkills` | 存默认字数、风格预设、自动审校开关等 |
| 进程内工具（不起子进程） | `src/tools/skills.ts` 中 `knowledge` 工具 | `novel` 工具同样纯 Node 实现，零依赖 |
| `contextHint` 注入 | `formatSkillsContext` → host `runtimeContext` | 每轮注入"当前在写哪本书、第几章、写作纪律" |
| 工具契约 `Tool` | `src/core/tools.ts` | `permission` / `targets`（写前快照）/ `previewOf`（改动预览）/ `trusted` |
| 检查点与撤销 | `src/core/checkpoint.ts`、`/undo` | 章节写坏了可以按轮撤销 |
| 子代理 | `src/tools/subagent.ts` | 审校、设定检索、伏笔扫描放到子代理，不占主上下文 |
| 待办清单 | `src/tools/todo.ts` | 一章的写作步骤可视化（规划→写→审→提交） |
| 提问通道 | `src/tools/ask.ts` | 关键剧情分支让用户选 |
| 验证闭环 | `src/core/verify.ts` | 扩展一个"小说验证器"：写完章节自动跑一致性检查 |
| 记忆 | `src/core/memory.ts` | 记作者偏好（如"不喜欢后宫""主角不圣母"），按工作目录隔离 |
| 上下文压缩 | `src/core/compact.ts` | 兜底；但正常流程靠上下文包，不靠压缩 |
| 用量看板 | `src/core/usage.ts` | 按会话统计每章花费 |
| 后台作业 | `src/tools/jobs.ts` | 导出 / 全书扫描等长任务放后台 |

结论：**不需要改 Agent 主循环**，绝大部分功能落在一个新的技能插件 + 一个新工具文件里，少量改动在 host（给界面推送工程状态）和 UI（工程面板）。

---

## 3. 总体架构

```mermaid
flowchart TD
    subgraph UI["ui-web 界面"]
        Panel["小说工程面板\n目录/进度/伏笔/人物"]
        Settings["设置 → 插件 → 网文写作"]
    end

    subgraph Host["src/host.ts"]
        Cmd["novel-status / novel-open 命令"]
        Ctx["runtimeContext\nformatSkillsContext"]
    end

    subgraph Agent["src/core/loop.ts（不改）"]
        LLM["模型"]
        Tools["ToolRegistry"]
    end

    subgraph Novel["src/tools/novel.ts（新增）"]
        T["novel 工具\n多 action"]
        Pack["上下文包组装器"]
        Lint["规则检查器"]
        Index["实体索引（投影）"]
    end

    subgraph Files["工作目录 / 小说工程（唯一真相）"]
        Meta["novel.json"]
        Bible["bible/ 设定"]
        Chars["characters/ 人物卡"]
        Outline["outline/ 大纲"]
        Chapters["chapters/ 正文"]
        Memo["memory/ 章摘要 / 状态 / 伏笔 / 时间线"]
    end

    Settings --> Ctx
    Panel <--> Cmd
    Cmd --> Novel
    Ctx --> LLM
    LLM <--> Tools
    Tools --> T
    T --> Pack
    T --> Lint
    T --> Index
    Pack --> Files
    Lint --> Files
    Index --> Files
    T --> Files
    LLM -. 子代理审校 .-> Tools
```

---

## 4. 小说工程目录结构

工程放在当前会话的工作目录（`opts.root`）下，默认子目录 `novel/`（可在插件设置里改）。这样天然复用 `Policy` 的"只能写工作目录"约束和检查点。

```text
<工作目录>/novel/
├── novel.json                 # 工程元信息（见 4.1）
├── bible/                     # 世界观设定（作者主导，模型可提议修改）
│   ├── world.md               # 世界背景、地理、历史
│   ├── power-system.md        # 力量体系 / 境界等级（有序列表，供单调性检查）
│   ├── factions.md            # 势力、宗门、组织
│   ├── glossary.md            # 专有名词表（标准写法 + 别名）
│   └── rules.md               # 硬设定（不可违反的规则，如"灵气复苏前无人能修炼"）
├── characters/
│   ├── _index.json            # 人物 id → 名字/别名/阵营/重要度
│   ├── lin-feng.md            # 人物卡：外貌、性格、口癖、动机、成长弧、关系
│   └── ...
├── outline/
│   ├── master.md              # 总纲：核心卖点、主线、终局
│   ├── volumes/
│   │   ├── v01.md             # 卷纲：本卷目标、高潮、主要冲突、章节范围
│   │   └── ...
│   └── chapters/
│       ├── c0001.plan.md      # 章纲：本章目标、场景列表、出场人物、爽点、章末钩子
│       └── ...
├── chapters/
│   ├── v01/
│   │   ├── c0001.md           # 正文（frontmatter 含标题/字数/状态）
│   │   └── ...
│   └── ...
├── memory/                    # 由 commit 生成的结构化记忆（可重建）
│   ├── summaries/
│   │   ├── c0001.json         # 章摘要（见 4.3）
│   │   └── ...
│   ├── state.json             # 人物动态状态快照（位置/境界/物品/伤势/关系）
│   ├── threads.json           # 伏笔 / 悬念台账（见 4.4）
│   └── timeline.json          # 故事内时间线
├── style/
│   ├── guide.md               # 文风指南：人称、句长、禁用词、叙述习惯
│   └── samples/               # 作者自己的样章（可选，供风格锚定）
└── .index/                    # 实体倒排索引等投影（可删，自动重建；建议 .gitignore）
```

### 4.1 `novel.json`

```json
{
  "title": "书名",
  "genre": ["玄幻", "升级流"],
  "pov": "third-limited",
  "tense": "past",
  "targetWords": 2000000,
  "chapterWords": { "min": 2200, "target": 3000, "max": 4000 },
  "currentVolume": "v01",
  "currentChapter": 37,
  "taboo": ["后宫", "降智反派"],
  "audience": "男频",
  "createdAt": 1797300000000,
  "updatedAt": 1797300000000
}
```

### 4.2 章节正文 frontmatter

```markdown
---
id: c0037
volume: v01
title: 第三十七章 雨夜截杀
status: committed        # draft | reviewed | committed
words: 3124
pov: lin-feng
storyTime: "天元历 312 年 七月初九 夜"
---

正文……
```

### 4.3 章摘要 `memory/summaries/c0037.json`

章节提交（commit）时由模型按固定 schema 产出，工具校验后落盘：

```json
{
  "id": "c0037",
  "title": "雨夜截杀",
  "summary": "120 字以内的剧情摘要",
  "events": ["林风在青石镇外遭血刀门截杀", "苏晴暴露隐藏身份"],
  "characters": ["lin-feng", "su-qing", "xue-dao-zhu"],
  "stateChanges": [
    { "who": "lin-feng", "field": "realm", "from": "炼气七层", "to": "炼气八层" },
    { "who": "lin-feng", "field": "items", "add": ["血刀令"] },
    { "who": "xue-dao-zhu", "field": "status", "to": "重伤逃走" }
  ],
  "newFacts": ["血刀门与城主府有勾结"],
  "threads": { "opened": ["t-012"], "advanced": ["t-003"], "closed": [] },
  "hook": "苏晴的玉佩上刻着林家族徽",
  "storyTime": "天元历 312 年 七月初九 夜",
  "words": 3124
}
```

### 4.4 伏笔台账 `memory/threads.json`

```json
[
  {
    "id": "t-003",
    "title": "林风父亲失踪之谜",
    "kind": "mystery",
    "openedAt": "c0002",
    "plannedCloseAt": "v03",
    "status": "open",
    "notes": ["c0015 发现父亲留下的残图", "c0037 苏晴玉佩带林家族徽"]
  }
]
```

`kind` 可选：`mystery`（谜团）、`foreshadow`（伏笔）、`promise`（承诺/约定）、`conflict`（未解决冲突）、`chekhov`（出场道具）。

---

## 5. 工具设计：`novel`

沿用现有技能的风格：**一个工具，多个 action**（与 `knowledge`、`archery` 一致），实现在新文件 `src/tools/novel.ts`，由 `createSkillTools` 或 `createDefaultTools` 注册。

### 5.1 action 一览

| action | 权限 | 说明 |
| --- | --- | --- |
| `init` | write | 在工作目录创建工程骨架和 `novel.json`（已存在则拒绝） |
| `status` | read | 工程概况：书名、进度、字数、当前卷/章、未收伏笔数、最近审校问题 |
| `bible` | read | 读 / 搜设定（`topic` 或 `keyword`） |
| `bible_update` | write | 修改设定文件（带 `previewOf` diff，关键设定变更进审批卡） |
| `character` | read | 读人物卡 + 当前动态状态（合并 `state.json`） |
| `character_update` | write | 新建 / 修改人物卡 |
| `outline` | read | 读总纲 / 卷纲 / 章纲 |
| `outline_update` | write | 写总纲 / 卷纲 / 章纲 |
| `context_pack` | read | **核心**：为第 N 章组装上下文包（见第 6 节） |
| `chapter_read` | read | 读章节正文（支持 offset/limit） |
| `chapter_write` | write | 写 / 覆盖章节草稿，返回字数统计和规则检查结果 |
| `chapter_commit` | write | 提交章节：校验并写入摘要、更新状态 / 伏笔 / 时间线、推进 `currentChapter` |
| `threads` | read | 伏笔台账查询（按状态 / 到期卷过滤） |
| `search` | read | 全书检索（关键词 / 人物 / 道具），返回 `章节:行号: 片段` |
| `check` | read | 规则一致性检查（见第 8.1 节），可指定章节范围 |
| `stats` | read | 字数曲线、每卷进度、人物出场频次 |
| `export` | write | 合并导出 txt / md（大工程转后台作业） |
| `reindex` | write | 删除并重建 `.index/` 与 `memory/` 中可推导的部分 |

### 5.2 Tool 契约要点

```ts
// src/tools/novel.ts（示意）
export function createNovelTool(opts: { root: () => string; states: () => Record<string, SkillState> | undefined }): Tool {
  return {
    name: 'novel',
    description: '长篇网文工程工具：……（按 action 说明，见 SKILL.md）',
    parameters: { /* action + 各 action 参数 */ },
    // 读写混合工具：按 action 区分，写类 action 才需要快照
    permission: 'write',
    trusted: true, // 用户启用插件即视为授权；写操作仍受 Policy 工作目录约束
    targets: (args) => writeTargetsOf(args),   // 写章节 / 设定前做检查点，支持 /undo
    previewOf: (args) => diffPreviewOf(args),  // bible_update / outline_update 显示改动
    dangerOf: (args) => dangerOf(args),        // 覆盖已 committed 章节、删改硬设定 → 逐条确认
    run: async (ctx, args) => dispatch(ctx, args),
  }
}
```

说明：

- **读写分离的权限**：现有 `Tool` 只有一个 `permission` 字段。两种做法：
  1. 拆成两个工具 `novel`（read）和 `novel_write`（write）——最贴合现有策略，`read-only` 档下写工具自然被拒。**推荐。**
  2. 单工具 + `dangerOf` 按 action 判定——改动少，但 `read-only` 档需要在 `run` 里自己拦。
- **`targets`**：返回本次要写的绝对路径（如 `chapters/v01/c0037.md`、`memory/state.json`），让 `checkpoint.ts` 在写前快照，`/undo` 可以把整章连同记忆一起撤回。
- **`dangerOf`**：以下情况强制进审批卡（`full` 档也问、不吃会话级放行缓存）：
  - 覆盖 `status: committed` 的章节；
  - 修改 `bible/rules.md`（硬设定）；
  - `chapter_commit` 里出现角色死亡、主要伏笔关闭等重大状态变更。

---

## 6. 上下文包（context_pack）—— 核心机制

### 6.1 为什么需要

一个百万字的工程，全文约 150 万 token 以上，任何模型都装不下。必须按"写这一章真正需要什么"做精确裁剪，并且**每章重新组装**，不依赖对话历史。

### 6.2 分层记忆与预算

`context_pack({ chapter: 37, budget: 24000 })` 按以下优先级装包，超预算时从低优先级开始裁：

| 层 | 内容 | 来源 | 默认预算（token） | 是否可裁 |
| --- | --- | --- | --- | --- |
| L0 恒定层 | 书名、类型、人称时态、文风指南精简版、禁忌、硬设定 | `novel.json` `style/guide.md` `bible/rules.md` | 1,500 | 否 |
| L1 规划层 | 总纲要点、本卷卷纲、**本章章纲** | `outline/` | 2,500 | 总纲可缩 |
| L2 近期层 | 上一章全文尾部 1,500 字 + 前 2~5 章摘要 | `chapters/` `memory/summaries/` | 4,000 | 章数可缩 |
| L3 人物层 | 本章出场人物卡（精简）+ 当前动态状态 | `characters/` `state.json` | 4,000 | 次要人物可缩 |
| L4 伏笔层 | 与本章人物 / 地点相关的未收伏笔 + 本卷计划收回的伏笔 | `threads.json` | 1,500 | 可缩 |
| L5 检索层 | 按章纲关键词 / 人物 / 道具从全书检索的历史片段 | `.index/` + 正文 | 余量 | 可全裁 |
| L6 远期层 | 更早章节按卷聚合的"卷摘要" | `memory/summaries/` 聚合 | 余量 | 可全裁 |

**Prompt Cache 友好排序**：L0 → L1 总纲 → L6 卷摘要 → … → 本章章纲放最后。不变的部分在前，相邻章节之间前缀尽量相同，命中 DeepSeek / Anthropic 的前缀缓存（呼应 `compact.ts` 头注释里"复用原对话前缀吃满 Prompt Cache"的思路）。

### 6.3 出场人物与检索关键词如何确定

1. 优先读章纲 `c0037.plan.md` 里显式列出的 `characters` / `locations` / `items`。
2. 章纲缺失时，从上一章摘要的 `characters` + `hook` 推断。
3. 用 `characters/_index.json` 的别名表做归一（"林风 / 林小子 / 风哥"→ `lin-feng`）。
4. 检索层按实体倒排索引（`.index/entities.json`：实体 → 出现过的章节与行号）取最近 N 处片段，每段截 300 字。

### 6.4 输出格式

上下文包以带标题分隔的 Markdown 返回，末尾附"本包装入清单"，便于模型和用户核对：

```markdown
# 写作上下文包：第 37 章（v01）

## 【L0】写作约束
……

## 【L1】本章章纲
……

## 【L3】出场人物当前状态
- 林风（lin-feng）：炼气七层；左臂旧伤未愈；持有：残图、青锋剑；与苏晴：互相试探
……

---
装入：L0 1.2k / L1 2.1k / L2 3.8k / L3 3.6k / L4 0.9k / L5 6.4k（12 段）/ L6 0
裁剪：L5 原有 21 段，按相关度保留 12 段
```

---

## 7. 写作工作流

### 7.1 工程生命周期

```mermaid
stateDiagram-v2
    [*] --> 立项: novel init
    立项 --> 世界观: bible_update
    世界观 --> 人物: character_update
    人物 --> 总纲: outline_update(master)
    总纲 --> 卷纲: outline_update(volume)
    卷纲 --> 章纲: outline_update(chapter)
    章纲 --> 写章
    写章 --> 审校
    审校 --> 写章: 有问题需修改
    审校 --> 提交
    提交 --> 章纲: 下一章
    提交 --> 卷末复盘: 本卷最后一章
    卷末复盘 --> 卷纲: 下一卷
    卷末复盘 --> [*]: 完本
```

立项到章纲这几步，每一步产出都要用户确认（`ask` 工具给出 2~4 个方案选项，或直接让用户在文件里改）。

### 7.2 单章写作时序

```mermaid
sequenceDiagram
    participant U as 作者
    participant A as Agent（主会话）
    participant N as novel 工具
    participant S as 子代理（审校）
    participant F as 工程文件

    U->>A: 写第 37 章
    A->>N: status
    N->>F: 读 novel.json / threads.json
    N-->>A: 进度 + 待收伏笔
    A->>N: outline(chapter=37)
    alt 章纲不存在
        A->>U: ask：给出 2~3 个章纲方案
        U-->>A: 选择方案 B
        A->>N: outline_update(chapter=37)
    end
    A->>N: context_pack(chapter=37)
    N->>F: 分层读取 + 检索
    N-->>A: 上下文包（约 24k token）
    A->>A: 写正文
    A->>N: chapter_write(37, 正文)
    N-->>A: 字数 3124 + 规则检查（2 个警告）
    A->>S: subagent：审校第 37 章（附章纲与人物状态）
    S-->>A: 问题清单（OOC 1 处、节奏 1 处）
    A->>N: chapter_write(37, 修改后正文)
    A->>N: chapter_commit(37, 摘要 JSON)
    N->>F: 写摘要 / 更新 state / threads / timeline
    N-->>A: 提交成功，进度 37/600
    A-->>U: 本章摘要 + 章末钩子 + 下一章建议
```

### 7.3 会话策略：一章一会话（推荐）

因为记忆全在文件里，**每章（或每 2~3 章）开一个新会话**是最便宜也最稳的用法：

- 会话历史短，不触发压缩，响应快、费用低；
- 不会因为压缩丢掉关键设定；
- 用量看板按会话统计，天然就是"每章花费"。

插件可以提供一个斜杠命令 `/chapter`（或侧栏"写下一章"按钮）：新建会话 → 自动发送"按 novel 工程写下一章"的首条指令。会话可放入以书名命名的分组（复用已有的分组新建对话功能）。

### 7.4 与 todo / ask / subagent 的配合

- **todo_write**：每章开头写一个固定 5 步清单（读状态 → 装包 → 写正文 → 审校 → 提交），界面上能看到进度。
- **ask**：章纲分歧、关键人物生死、是否提前收伏笔等决策点。
- **subagent**：
  - 审校（见 8.2），只回传问题清单；
  - "设定考古"：如"查一下第 1~100 章里苏晴说过哪些关于她师门的话"，子代理大量 `search` / `chapter_read`，只把结论带回主会话。

---

## 8. 一致性与质量保障

### 8.1 规则检查（`check`，确定性，零 token）

在 `chapter_write` 和 `chapter_commit` 时自动执行，也可单独调用：

| 检查项 | 规则 | 级别 |
| --- | --- | --- |
| 字数 | 不在 `chapterWords.min~max` 区间 | 警告 |
| 专有名词 | 正文出现 `glossary.md` 里登记的错误写法 / 近形字 | 错误 |
| 人名 | 出现未登记的、与已有人名编辑距离 ≤1 的名字（疑似错别字） | 警告 |
| 已退场人物 | `state.json` 中 `status=dead` 的人物以非回忆方式出场 | 错误 |
| 境界单调性 | `stateChanges` 中境界按 `power-system.md` 顺序倒退且无说明 | 错误 |
| 物品 | 使用了 `state.json` 中该角色未持有的关键道具 | 警告 |
| 时间线 | `storyTime` 早于上一章且章纲未标注"倒叙 / 回忆" | 警告 |
| 伏笔引用 | `chapter_commit` 关闭了不存在或已关闭的伏笔 | 错误 |
| 禁用词 / 禁忌 | 命中 `style/guide.md` 禁用词或 `novel.json.taboo` | 警告 |
| 重复 | 与前 3 章有长度 ≥40 字的重复片段（防模型复读） | 警告 |
| 章末钩子 | 最后 300 字没有悬念 / 冲突 / 反转迹象（启发式） | 提示 |

错误级问题会阻止 `chapter_commit`（返回非零 `exitCode` 和问题列表，模型修改后重试）。

### 8.2 模型审校（子代理，可选、可关）

插件设置项"提交前自动审校"开启时，`contextHint` 会要求模型在 commit 前派一个子代理审校，审校清单：

1. **人设**：主要人物言行是否符合人物卡（性格、口癖、立场、智商）。
2. **设定**：是否违反 `bible/rules.md` 和力量体系。
3. **节奏**：是否有超过 800 字的无冲突段落；爽点是否兑现章纲。
4. **钩子**：章末是否留下让人想点下一章的悬念。
5. **文风**：人称、时态、句长是否符合 `style/guide.md`。
6. **水文**：重复描写、无意义对话、凑字数的环境描写。

子代理只输出结构化问题清单（位置 + 问题 + 建议），不直接改稿。

### 8.3 接入验证闭环

`src/core/verify.ts` 目前按项目类型探测测试命令（npm / pytest / cargo 等），且只在本轮有 `write/edit` 成功时才跑。扩展方式：

- `detectVerifier` 增加一条：工作目录存在 `novel/novel.json` 时，验证器为内置的 `novel check --changed`（进程内调用，不起 shell）。
- 判定条件从"本轮 write/edit 成功"扩展为"本轮 `novel_write` 成功"。
- 规则检查有错误级问题时，输出喂回模型自动修（复用现有 `maxVerifyRounds` 上限，避免无限修）。

### 8.4 卷末复盘

本卷最后一章提交后，`contextHint` 提示模型做一次复盘：

- 生成卷摘要（写入 `memory/summaries/v01.json`），供 L6 远期层使用；
- 列出本卷未收伏笔，询问作者是延期还是放弃；
- 统计本卷人物出场频次，提示"消失过久"的重要配角。

---

## 9. 插件注册与配置

### 9.1 `SKILL_DEFS` 新增条目

```ts
{
  id: 'novel',
  title: '长篇网文写作',
  summary: '小说工程化写作：设定/人物/大纲/章节/伏笔台账，按章组装上下文包，提交时自动维护记忆与一致性检查。',
  tool: 'novel',
  files: ['SKILL.md'],
  entry: '',            // 纯进程内实现，与 knowledge 一样不物化脚本
  fields: [
    { key: 'dir', label: '工程子目录', placeholder: 'novel', defaultValue: 'novel' },
    { key: 'chapterWords', label: '每章目标字数', placeholder: '3000', defaultValue: '3000' },
    { key: 'packBudget', label: '上下文包预算（token）', placeholder: '24000', defaultValue: '24000' },
    { key: 'autoReview', label: '提交前自动审校（on/off）', placeholder: 'on', defaultValue: 'on' },
    { key: 'confirmOutline', label: '大纲变更需确认（on/off）', placeholder: 'on', defaultValue: 'on' },
  ],
  contextHint: (cfg) =>
    `- novel：长篇网文写作已启用（工程目录 ${cfg.dir || 'novel'}/，每章约 ${cfg.chapterWords || 3000} 字）。` +
    '写章前必须先 status + context_pack，不要凭记忆写设定；写完 chapter_write 再 chapter_commit，' +
    'commit 时如实填写人物状态变化与伏笔开/收；' +
    (cfg.autoReview === 'off' ? '' : '提交前派 subagent 审校；') +
    '总纲/卷纲/硬设定的修改先征得作者同意。',
}
```

说明：现有 `SkillField` 只有文本输入。`autoReview` 这类开关先用 `on/off` 文本兼容；后续可给 `SkillField` 加 `type: 'text' | 'number' | 'toggle' | 'select'`，界面相应渲染开关和下拉（对其他插件也有用）。

### 9.2 `contextHint` 的动态增强

`contextHint` 目前签名是 `(config) => string`，只能拿到插件配置。为了在每轮注入"当前在写哪本书、第几章"，有两种做法：

1. **推荐**：把签名扩展为 `(config, env: { root: string }) => string | Promise<string>`，`formatSkillsContext` 传入当前工作目录，novel 插件读 `novel/novel.json` 生成一行进度提示（如"《XXX》v01 第 37 章，未收伏笔 12 个，其中 3 个计划在本卷收回"）。
2. 不改签名，在 host 的 `runtimeContext` 里单独拼一段 novel 状态（会在 host.ts 里加硬编码分支，不推荐，违背 `contextHint` 消除硬编码分支的初衷）。

---

## 10. 界面设计

### 10.1 设置面板

沿用现有"插件与 MCP → 内嵌技能"卡片：启用开关、字段表单、查看 `SKILL.md`。

### 10.2 小说工程面板（第二阶段）

在标题栏新增入口（与"用量记录看板"同级的图标按钮），打开宽弹窗，复用 `.settings-mask` / `.settings` 暗色样式（与 `UsagePanel` 一致）：

| 区块 | 内容 |
| --- | --- |
| 顶部概览 | 书名、类型、总字数 / 目标字数进度条、当前卷 / 章、最近更新时间 |
| 目录树 | 卷 → 章，状态徽标（草稿 / 已审 / 已提交），字数；点击预览正文 |
| 伏笔看板 | 按状态分栏（未收 / 推进中 / 已收），超过计划卷仍未收的标红 |
| 人物状态 | 主要人物当前境界、位置、关键道具、最近出场章节 |
| 字数曲线 | 每日 / 每章字数柱状图（复用 UsagePanel 的纯 CSS 柱状图实现） |
| 快捷操作 | "写下一章"（新建分组会话并发送指令）、"全书检查"、"导出" |

### 10.3 Host 协议新增

| 命令 | 返回事件 | 说明 |
| --- | --- | --- |
| `novel-status` | `novel-status` | 工程概览 + 目录树（只含元数据，不含正文） |
| `novel-chapter` | `novel-chapter` | 单章正文（预览用） |
| `novel-threads` | `novel-threads` | 伏笔台账 |
| `novel-next` | `ready` | 新建会话（放入书名分组）并发送"写下一章"首条指令 |

这些事件和 `usage-report`、`dirs-listed` 一样在 `App.tsx` 里提前分流，并记得同步 `seq`（避免之前出现过的 seq 断档误触发 resync）。

---

## 11. 成本与模型策略

| 环节 | 建议模型 | 理由 |
| --- | --- | --- |
| 总纲 / 卷纲 / 人物设定 | 强模型（高思考等级） | 决定全书质量，调用次数少 |
| 章纲 | 强模型或中档 | 每章一次，篇幅短 |
| 正文 | 中档 / flash 模型 | 量最大，靠上下文包保证一致性 |
| 审校子代理 | 中档 | 结构化输出，可并行 |
| 摘要（commit） | flash | 抽取任务，模板固定 |

PackLeader 已支持会话级切换模型和思考等级，可以在 `SKILL.md` 里给出推荐搭配；后续可让子代理单独指定模型（目前子代理沿用父会话的供应商 / 模型）。

估算（每章 3,000 字）：上下文包约 24k 输入 token（大部分命中前缀缓存）+ 正文输出约 4.5k token + 审校约 10k 输入 / 1k 输出 + 摘要约 5k 输入 / 0.5k 输出。具体花费可直接在用量看板里按会话（≈按章）查看。

---

## 12. 安全与合规

- **写入范围**：所有写操作限定在 `<工作目录>/<dir>/` 内，文件名统一过 `sanitize`（参考 `sanitizeKbName`），拒绝 `..` 和绝对路径。
- **可撤销**：写操作声明 `targets`，接入检查点；`/undo` 可撤回整章及其记忆更新。
- **重大变更确认**：覆盖已提交章节、改硬设定、角色死亡等通过 `dangerOf` 逐条确认。
- **原创性**：`SKILL.md` 明确约束不得大段复制他人作品；风格样本只来自 `style/samples/` 中用户自己的文本。
- **内容合规**：遵守模型提供方和发布平台的内容政策；插件不提供绕过内容安全策略的能力。

---

## 13. 分阶段落地计划

| 阶段 | 范围 | 主要改动 | 验收标准 |
| --- | --- | --- | --- |
| **P0 最小可用** | 工程骨架、读写章节、上下文包、提交与记忆 | `SKILL_DEFS` 新增 `novel`；新增 `src/tools/novel.ts`（`init/status/outline/outline_update/context_pack/chapter_write/chapter_read/chapter_commit/threads/character`）；`src/skills/novel/SKILL.md` | 从零立项写完 10 章；每章上下文包 ≤ 预算；第 10 章能正确引用第 1 章设定 |
| **P1 一致性** | 规则检查、检索索引、审校流程 | `check`、`search`、`reindex`；`.index/entities.json`；`dangerOf`；`contextHint` 动态进度 | 人为注入"死人复活 / 境界倒退 / 名字写错"能被 `check` 拦下 |
| **P2 体验** | 工程面板、写下一章、导出 | host `novel-*` 命令；`NovelPanel.tsx`；`export`；`/chapter` 斜杠命令 | 面板能看进度和伏笔；一键开新会话写下一章 |
| **P3 增强** | 验证闭环接入、`SkillField` 类型扩展、子代理指定模型 | `verify.ts`、`skills.ts`、`subagent.ts` | 写完自动检查并自动修；设置面板出现开关和下拉 |

---

## 14. 测试策略

沿用仓库的 `node --test`（`npm test`），新增 `test/novel.test.ts`：

- `init` 生成的目录结构和 `novel.json` 字段正确；重复 `init` 被拒绝。
- `context_pack`：
  - 预算小于 L0 + L1 时仍保证 L0 和本章章纲完整；
  - 别名归一后能取到正确人物卡；
  - 同一工程连续两章的包前缀一致（缓存友好）。
- `chapter_commit`：
  - 摘要 schema 校验（缺字段、未知人物 id、关闭不存在的伏笔都返回错误）；
  - `state.json` / `threads.json` / `timeline.json` 正确更新；
  - 删除 `memory/` 后 `reindex` 能从章节 frontmatter 和摘要重建。
- `check`：每条规则各一个正例和反例。
- 路径安全：`chapter_write` 传入 `../` 或绝对路径被拒绝。
- 端到端：参照 `test/host.e2e.test.ts`，用假 LLM 跑一章"装包 → 写 → 提交"完整流程。

---

## 15. 风险与待决问题

| 问题 | 说明 | 建议 |
| --- | --- | --- |
| 读写权限拆分 | 单工具无法同时声明 read 和 write | 拆成 `novel` + `novel_write` 两个工具 |
| `contextHint` 无法读工程状态 | 当前签名只有配置 | 扩展签名，传入 `root`（见 9.2） |
| 摘要质量依赖模型 | commit 时模型漏报状态变化，记忆就会出错 | 规则检查兜底 + 审校子代理复核 `stateChanges`；摘要可人工编辑 |
| 检索精度 | 纯关键词 / 实体倒排对"语义相关"召回有限 | P0~P1 先用实体索引；后续可选本地 embedding（需评估是否破坏零依赖原则） |
| 超长工程性能 | 数千章时全书检查、索引重建变慢 | 增量索引（按章节 mtime）；全书检查转后台作业 |
| 多本书 | 一个工作目录只放一本书是否够用 | P0 一个目录一本；需要多本时用不同工作目录 + 会话分组 |
| `SkillField` 只支持文本 | 开关和数字项体验差 | P3 扩展字段类型 |
