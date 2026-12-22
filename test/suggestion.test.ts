import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { extractFollowUpSuggestion } from '../ui-web/src/suggestion.ts'

describe('extractFollowUpSuggestion 下一步建议提取', () => {
  it('提取「下一步就是…」并去掉尾部反问与备选分支', () => {
    const reply = [
      '审校 35/40 达标、无高危问题，已提交落盘（4 个新伏笔入账）',
      '验证方式：打开 `chapters/v01/c0001.md` 读正文；`outline/master.md` 看三卷走向。',
      '下一步就是第 2 章：父子摊牌、观纹残页、林战吐露当年废修真相。要继续吗？或者你先读第 1 章，有不满意的地方我改。',
    ].join('\n')
    assert.equal(
      extractFollowUpSuggestion(reply),
      '继续第 2 章：父子摊牌、观纹残页、林战吐露当年废修真相',
    )
  })

  it('提取末尾确认问句为直接指令', () => {
    assert.equal(
      extractFollowUpSuggestion('已修复完成。\n\n需要我现在执行 `npm run dist` 重新打包并提交推送吗？'),
      '执行 npm run dist 重新打包并提交推送',
    )
    assert.equal(
      extractFollowUpSuggestion('如需立即打新的安装包，告诉我即可。'),
      '打新的安装包',
    )
  })

  it('提取「如果你希望我顺手做以下任一项」后的首条建议', () => {
    const reply = [
      '如果你希望我顺手做以下任一项，告诉我即可：',
      '1. 在阅读模式里增加自动检测与一键安装；',
      '2. 修复安装在线音色乱码问题。',
    ].join('\n')
    assert.equal(extractFollowUpSuggestion(reply), '在阅读模式里增加自动检测与一键安装')
  })

  it('普通陈述回复不误触发建议', () => {
    assert.equal(extractFollowUpSuggestion('已完成修改并推送到 origin/2.0。'), '')
    assert.equal(extractFollowUpSuggestion(''), '')
  })
})
