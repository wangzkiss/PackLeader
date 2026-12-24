/**
 * 网文写作公共铁律、流派覆盖规则与标准化审校评分清单。
 *
 * 设计目标：
 *   - 文本保持精炼高信噪比，放进 context_pack 的 L0 恒定层以稳定命中 Prompt Cache；
 *   - 支持 5 种主流网文流派叠加 + 项目自定义 `style/writing-rules.md`；
 *   - 审校清单采用 4 维 40 分制（≥32 达标不碰全文，不达标只给局部修改），省 token 且避免破坏已写好的段落。
 */

export type NovelGenreStyle = 'general' | 'lowkey' | 'reversal' | 'farming' | 'epic' | 'daily'

export const NOVEL_GENRE_STYLES: readonly NovelGenreStyle[] = [
  'general',
  'lowkey',
  'reversal',
  'farming',
  'epic',
  'daily',
] as const

export const GENRE_STYLE_LABELS: Record<NovelGenreStyle, string> = {
  general: '通用网文',
  lowkey: '幕后低调流',
  reversal: '反套路打脸流',
  farming: '种田经营流',
  epic: '热血战斗流',
  daily: '轻松日常流',
}

/** 归一化流派标识；无法识别时返回 undefined */
export function normalizeGenreStyle(raw?: string): NovelGenreStyle | undefined {
  const s = (raw ?? '').trim().toLowerCase()
  if (!s) return undefined
  if ((NOVEL_GENRE_STYLES as readonly string[]).includes(s)) return s as NovelGenreStyle
  if (/低调|幕后|苟|隐居|闷声|老六/.test(s)) return 'lowkey'
  if (/反套路|扮猪吃虎|打脸|迪化/.test(s)) return 'reversal'
  if (/种田|经营|开店|基建|领主|商战/.test(s)) return 'farming'
  if (/热血|战斗|争霸|无敌|高燃|征战/.test(s)) return 'epic'
  if (/日常|轻松|治愈|慢生活|美食|搞笑/.test(s)) return 'daily'
  return undefined
}

/** 根据显式配置或 genre 标签自动推断流派风格 */
export function detectGenreStyle(genres?: string[], explicit?: string): NovelGenreStyle {
  const direct = normalizeGenreStyle(explicit)
  if (direct) return direct
  for (const g of genres ?? []) {
    const hit = normalizeGenreStyle(g)
    if (hit) return hit
  }
  return 'general'
}

/** 公共网文写作铁律（精简版，固定注入 L0 层） */
export const COMMON_WRITING_RULES = [
  '### 网文写作铁律',
  '1. **修为与战力一致**：境界名只用 `bible/power-system.md` 原文，不自创新境界；有「真实修为 vs 对外展示」时，战斗破坏力必须匹配对外展示修为，遮掩动作当场写出；修为变更需有剧情过渡。',
  '2. **金手指边界**：严禁越过设定边界临时新增能力（如未声明的读心/预知/鉴定/扫描/自动策略）；边界模糊时宁可不触发。',
  '3. **节奏与爽点闭环**：对话与动作占 70% 以上，**严禁连续 ≥4 段无对话的纯旁白/内心戏**——双人/多人场景隔 2~3 段必插短台词、追问或打断；单人独处/修炼/试验场景隔 2~3 段穿插带引号的短促低念/口诀/自语或外部声响打断；**连续压抑不超过 2 章**，单章须有明确推进或小爽点/阶段收益兑现（黄金三章内必有一次实质反制），大收益必带新风险/留痕；章末留钩子。',
  '4. **精简防注水**：突破/升级 ≤3 句；系统提示 ≤1 句且不复述面板、不做资产报账；情绪反应写动作或表情二选一；同一信息不反复换说法重复；局部改稿后须通读衔接段，杜绝重复句与人物进出动线穿帮。',
  '5. **连贯、位差与口径自洽**：贵重物品转移必写动作并同步 `state_changes(field=items)`；**低位角色面对实力/地位悬殊的高位对手，严禁无底牌当面掀桌或降智硬顶，须用试探、借势、信息差或留后手周旋**；年龄差、日期跨度、货币进位与大额账目须与前文及台账逐笔自洽；每章带时间参照词；正文禁用「主角/男主」和「第X章」回指（标题除外）；少用「不是…而是…」句式。',
].join('\n')

/** 流派差异化覆盖规则 */
const GENRE_OVERLAYS: Record<NovelGenreStyle, string> = {
  general: '',
  lowkey: [
    '### 流派覆盖：幕后低调流',
    '- **信息差快感**：主角绝不当众显圣，爽点来自「读者知情、书中人蒙在鼓里」。',
    '- **出手优先级**：暗中布局远程触发 → 送礼/设饵让敌人自食其果 → 借刀杀人 → 被迫当众出手（只用展示修为，迅速找借口脱身，旁人将信将疑，禁「众人震惊下跪」）。',
    '- **收益克制**：返还/收获一句带过并落到具体用途，不列资产清单，章末暗示敌人误判或新风险。',
  ].join('\n'),
  reversal: [
    '### 流派覆盖：反套路打脸流',
    '- **预期违背**：先让对手按常规套路笃定稳赢，再用主角非常规手段或底牌一击破局。',
    '- **打脸利落**：铺垫不过长、出手不废话解释，反派翻车由其自身傲慢/贪婪引发，烘托用细节和旁人反应而非旁白硬夸。',
  ].join('\n'),
  farming: [
    '### 流派覆盖：种田经营流',
    '- **具象进展**：每章落实至少一个可见成果（新配方/新渠道/口碑扩散/关键客户/技术改良），用交易与日常细节体现增长。',
    '- **账目不枯燥**：数据点到为止，重点写「赚到之后解决了什么难题/引来什么同行竞争或外部变量」。',
  ].join('\n'),
  epic: [
    '### 流派覆盖：热血战斗流',
    '- **代价与张力**：强敌有压迫感、有独立智商与底牌，主角胜利需付出代价或靠战术破局，避免无脑碾压。',
    '- **画面节奏**：战斗写关键招式博弈与胜负拐点，不逐帧报菜名，高潮段落短句加速。',
  ].join('\n'),
  daily: [
    '### 流派覆盖：轻松日常流',
    '- **生活质感**：以人物互动、反差萌、小确幸与轻冲突推进，对话自然有梗，不强行制造苦大仇深。',
    '- **暗线牵引**：轻松表层下保持一条温和的主线或人物关系成长，每章留轻钩子或余味。',
  ].join('\n'),
}

/** 组装 L0 写作规则文本（公共铁律 + 流派覆盖 + 项目自定义 rules） */
export function buildWritingRulesText(genreStyle: NovelGenreStyle = 'general', customRules = ''): string {
  const parts = [COMMON_WRITING_RULES]
  const overlay = GENRE_OVERLAYS[genreStyle]
  if (overlay) parts.push(overlay)
  if (customRules.trim()) parts.push(`### 本书自定义写作规则\n${customRules.trim()}`)
  return parts.join('\n\n')
}

/** 生成标准化章节审校指南（供 subagent 审校使用） */
export function buildReviewGuide(opts: {
  genreStyle?: NovelGenreStyle
  reviewerModel?: string
  chapter?: number
}): string {
  const style = opts.genreStyle ?? 'general'
  const overlay = GENRE_OVERLAYS[style]
  const modelHint = opts.reviewerModel
    ? `- 建议调用 \`subagent\` 时传入 \`model: "${opts.reviewerModel}"\` 以独立视角审校。\n`
    : ''
  return [
    `# 章节审校与局部润色指南（流派：${GENRE_STYLE_LABELS[style]}）`,
    '',
    '核心原则：**只改必须改的，达标不碰全文**。',
    modelHint.trim(),
    '## 一、4 维 40 分制评分（每项 0~10 分）',
    '1. **好读吗（0~10）**：无连续纯内心戏/生僻堆砌/反复复述同一信息/系统报账化。',
    '2. **爽吗（0~10）**：铺垫不过长、主角主动作为、有当章小爽点闭环且伴随合理代价/风险。',
    '3. **快吗（0~10）**：开篇快进场景、无拖沓过渡、推进主线/卖点、章末钩子有追读欲。',
    '4. **对吗（0~10）**：对话语音符合人设、真实/对外修为与破坏力匹配、金手指不越界、无出戏词（「主角」「第X章」「不是…而是…」高频）。',
    '',
    '## 二、7 维一致性 P0 红线（命中即视为高危问题）',
    '- 境界名不在 `bible/power-system.md` 或无过渡倒退/跳级',
    '- 真实修为 vs 对外展示修为混淆、打斗威力不匹配展示修为',
    '- 金手指临时出现未声明能力（读心/预知/鉴定/扫描/自动策略等）',
    '- 已死角色非回忆出场、配角战力超模无伏笔、反派起疑后行为断裂',
    '- 贵重物品凭空出现或瞬移、功法名称前后不统一',
    '- 故事时间倒退、年龄/时间差算错、货币进位或大额数值与前文台账矛盾',
    '- 与前文伏笔/硬设定（`bible/rules.md`）直接冲突，或低位角色无底牌降智硬顶高位强敌',
    overlay ? `\n${overlay}` : '',
    '',
    '## 三、结论与输出规范',
    '- **总分 ≥ 32/40 且无 P0 高危问题** → 结论「达标」，只输出评分 + 1~2 句亮点，**不改正文**。',
    '- **总分 < 32/40 或存在 P0 高危问题** → 结论「需修改」，**禁止输出全文**，只输出：',
    '  1. 问题清单（维度 / 位置 / 问题 / 严重度 高/中/低）；',
    '  2. 精准段落替换建议（原文 ≤3 句 → 修改为 → 一句话理由；修改后须核对前后 2 段无重复句与动线穿帮）。',
    `- 审校结束后，调用 \`novel_write(action="quality_record", chapter=${opts.chapter ?? 'N'}, score=..., max_score=40, high_issues=..., review_summary="...")\` 落盘评分趋势。`,
  ]
    .filter((x) => x !== undefined)
    .join('\n')
}
