/**
 * 审批应答者：终端交互。
 *
 * 一次一授权；默认拒绝（空回车 = 拒），避免「手快回车」放行危险操作。
 * `d` 展开完整参数与完整 diff，`a` 不提供——刻意没有 allow-always。
 */

import type { ApprovalRequest, Approver } from '../core/approval.ts'
import type { DiffPreview } from '../core/diff.ts'
import type { Decision } from '../core/types.ts'
import { bold, cyan, dim, gray, green, red, yellow } from './render.ts'

export interface PromptFn {
  /** 返回 null 表示输入已结束（EOF），按拒绝处理 */
  (question: string): Promise<string | null>
}

/** 卡片里默认显示多少行 diff：够看清改了什么，又不至于把提示符顶出屏幕 */
const DIFF_HEAD_LINES = 18

/** 一行 diff 上色：+ 绿、- 红、@@ 青、其余灰 */
function paint(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---')) return dim(line)
  if (line.startsWith('@@')) return cyan(line)
  if (line.startsWith('+')) return green(line)
  if (line.startsWith('-')) return red(line)
  return gray(line)
}

/** 卡片头部那一行摘要：「修改 src/a.ts  +3 −1」 */
export function diffHead(d: DiffPreview): string {
  const what = d.created ? '新建' : d.note === '内容没有变化' ? '无改动' : '修改'
  const parts = [`${what} ${bold(d.path)}`]
  if (d.added) parts.push(green(`+${d.added}`))
  if (d.removed) parts.push(red(`−${d.removed}`))
  if (d.note && d.note !== '内容没有变化') parts.push(gray(d.note))
  return parts.join('  ')
}

/**
 * 把 diff 排成带左边框的几行。
 * expanded=false 时只给前 DIFF_HEAD_LINES 行，剩下用「还有 N 行」带过。
 */
export function formatDiff(d: DiffPreview, expanded = false): string[] {
  const lines = [`│ ${diffHead(d)}`]
  if (!d.text) {
    // 没有正文只有几种情况：文件太大降级、二进制、内容未变。
    // 这时候 note 才是信息本体，别硬套「没有差异」这句话。
    if (d.note) lines.push(`│ ${gray(`（${d.note}）`)}`)
    else if (d.created) lines.push(`│ ${gray('（新建空文件）')}`)
    else lines.push(`│ ${gray('（没有可显示的内容差异）')}`)
    return lines
  }
  const body = d.text.split('\n').filter((l) => !l.startsWith('---') && !l.startsWith('+++'))
  const shown = expanded ? body : body.slice(0, DIFF_HEAD_LINES)
  for (const l of shown) lines.push(`│ ${paint(l)}`)
  if (!expanded && body.length > shown.length) {
    lines.push(`│ ${gray(`… 还有 ${body.length - shown.length} 行（按 d 看全部）`)}`)
  }
  return lines
}

export class TerminalApprover implements Approver {
  private ask_: PromptFn
  private forceDeny: boolean

  constructor(ask: PromptFn, opts: { forceDeny?: boolean } = {}) {
    this.ask_ = ask
    this.forceDeny = opts.forceDeny ?? false
  }

  async ask(req: ApprovalRequest): Promise<Decision> {
    if (this.forceDeny) return 'denied'
    const lines = [
      '',
      yellow('┌ 需要确认 ' + '─'.repeat(46)),
      `│ ${bold(req.tool)}  ${dim(req.reason)}`,
    ]
    // 有 diff 时先给 diff（这是真正要判断的东西），detail 退到第二行
    if (req.diff) {
      lines.push(...formatDiff(req.diff))
      const target = (req.detail ?? '').replace(/\s+/g, ' ')
      if (target) lines.push(`│ ${gray(target.slice(0, 200))}`)
    } else if (req.detail) {
      const d = req.detail.replace(/\s+/g, ' ').slice(0, 200)
      lines.push(`│ ${gray(d)}`)
    }
    lines.push(yellow('└' + '─'.repeat(54)))
    process.stdout.write(`${lines.join('\n')}\n`)

    for (;;) {
      const raw = await this.ask_(`  [y] 允许一次   [n] 拒绝   [d] 看完整参数与 diff   ${gray('(默认拒绝)')} `)
      if (raw === null) return 'denied' // 输入结束，按拒绝处理
      const a = raw.trim().toLowerCase()
      if (a === 'y' || a === 'yes') return 'allowed-once'
      if (a === 'd') {
        if (req.diff) process.stdout.write(`${formatDiff(req.diff, true).join('\n')}\n`)
        process.stdout.write(`${gray(req.detail ?? '(无额外参数)')}\n`)
        continue
      }
      if (a === 'n' || a === 'no' || a === '') return 'denied'
      process.stdout.write(`${red('  ?')} 请输入 y / n / d\n`)
    }
  }
}
