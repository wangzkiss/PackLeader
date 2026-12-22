/**
 * 从助手最后一条回复中提取「下一步建议」，供对话框以幽灵提示展示，按 Tab 一键填入。
 * 纯本地启发式解析，零额外模型调用、零延迟；宁缺毋滥，未命中明确建议句式时返回空串。
 */

const MAX_SUGGESTION_LEN = 96

/** 剥离常见 Markdown 格式，保留干净文本 */
function stripMarkdown(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

/** 裁到合适长度并去掉首尾多余标点 */
function polish(raw: string): string {
  let s = raw
    .replace(/^[\s\-*•·—–:：,，;；。]+/, '')
    .replace(/[\s,，;；:：]+$/, '')
    .replace(/[？?！!。]+$/, '')
    .trim()
  if (s.length > MAX_SUGGESTION_LEN) {
    const cut = s.slice(0, MAX_SUGGESTION_LEN)
    const idx = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('，'), cut.lastIndexOf(' '))
    s = (idx >= 24 ? cut.slice(0, idx) : cut).trim()
  }
  return s.length >= 4 ? s : ''
}

const LEADING_ACTION_RE =
  /^(?:继续|开始|写|续写|执行|运行|修改|修复|更新|删除|移除|添加|新增|安装|打包|编译|构建|提交|推送|查看|检查|排查|分析|测试|验证|重构|优化|启用|打开|创建|生成|合并|部署|发布|帮我|请)/

/** 将「下一步就是第 2 章：xxx」这类陈述规范成可直接发送的用户指令 */
function toActionableNextStep(body: string): string {
  const cleaned = polish(
    body
      // 去掉末尾附带的反问或备选分支，如「。要继续吗？或者你先读第 1 章…」
      .replace(/[。！!]?\s*(?:要继续吗|需要继续吗|要开始吗|现在继续吗|继续吗|要我继续吗|是否继续|要现在|或者你先|或者先|如果你先|也可以先)[\s\S]*$/, ''),
  )
  if (!cleaned) return ''
  return LEADING_ACTION_RE.test(cleaned) ? cleaned : `继续${cleaned}`
}

/**
 * 从助手最后一条回复中提取单条下一步建议。
 * 未匹配到明确建议时返回空串。
 */
export function extractFollowUpSuggestion(text: string | undefined | null): string {
  if (!text || !text.trim()) return ''
  // 去掉代码块后按行分析末尾 14 行
  const withoutCode = text.replace(/```[\s\S]*?```/g, '\n')
  const lines = withoutCode
    .split(/\r?\n/)
    .map((l) => stripMarkdown(l))
    .filter(Boolean)
  if (!lines.length) return ''

  const tailLines = lines.slice(-14)

  // 1) 优先匹配显式「下一步 / 接下来」句式（从后往前找最贴近结尾的那条）
  for (let i = tailLines.length - 1; i >= 0; i--) {
    const line = tailLines[i]!
    const m = /(?:下一步(?:就是|建议|可以|计划|安排)?|接下来(?:就是|可以|建议)?)\s*[：:，,]?\s*(.+)$/.exec(line)
    if (m && m[1]) {
      const candidate = toActionableNextStep(m[1])
      if (candidate) return candidate
    }
  }

  // 2) 匹配末尾的「如果你希望我顺手做以下任一项：/ 建议下一步：」后的第 1 条列表项
  for (let i = tailLines.length - 2; i >= 0; i--) {
    const line = tailLines[i]!
    if (/(?:以下任一项|可以继续|建议下一步|可选操作|接下来可以|你可以让我|顺手做)/.test(line)) {
      const next = tailLines[i + 1] ?? ''
      const item = /^(?:\d+[.、)\]]|[-*•])\s*(.+)$/.exec(next)
      if (item && item[1]) {
        const cleaned = polish(item[1].replace(/[；;。].*$/, ''))
        if (cleaned) return cleaned
      }
    }
  }

  // 3) 匹配末尾的询问确认句（如「需要我现在执行 npm run dist 重新打包并提交推送吗？」「要不要帮你把 X 改掉？」）
  for (let i = tailLines.length - 1; i >= Math.max(0, tailLines.length - 4); i--) {
    const line = tailLines[i]!
    // 按句号/分号拆分，取包含问句的子句
    const sentences = line.split(/(?<=[。？！?!])\s*/).filter(Boolean)
    for (let j = sentences.length - 1; j >= 0; j--) {
      const sent = sentences[j]!
      if (!/[？?]$/.test(sent) && !/(?:吗|呢|告诉我即可|告诉我|说一声即可)[。！!？?]?$/.test(sent)) continue
      const askMatch =
        /^(?:是否)?(?:需要|要不?要|要|想|可以)(?:我)?(?:现在|直接|立刻|马上|顺手|帮你|为你|替你)?\s*(.+?)(?:吗|呢)?[？?]?$/.exec(
          sent,
        )
      if (askMatch && askMatch[1]) {
        // 如果包含「还是…」，保留整句去掉问号即可，否则直接作为指令
        let body = askMatch[1]
          .replace(/^(?:帮你|为你|替你|现在|直接|立刻|马上|顺手)\s*/, '')
          .replace(/[,，]\s*(?:告诉我即可|请告诉我|说一声即可).*$/, '')
        const cleaned = polish(body)
        if (cleaned && !/^(?:哪|什么|怎么|为什么|吗)$/.test(cleaned)) {
          return cleaned
        }
      }
      // 兜底：「如需立即打新的安装包（npm run dist）或提交推送，告诉我即可。」
      const ifNeed = /^如需(?:要)?(?:立即|直接|现在)?\s*(.+?)(?:[,，]\s*(?:告诉我|请告诉|说一声|回复).*)?[。！!]?$/.exec(
        sent,
      )
      if (ifNeed && ifNeed[1]) {
        const cleaned = polish(ifNeed[1])
        if (cleaned) return cleaned
      }
    }
  }

  return ''
}
