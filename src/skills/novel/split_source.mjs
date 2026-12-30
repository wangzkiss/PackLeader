// split_source.mjs — 把「每行一段」的中文 txt 章节按句末标点切成句子清单
// 用法: node split_source.mjs <源txt> [--json]
// 输出: 每行 [段号-句序] 中文句子...  末尾 TOTAL paras=.. sents=..
//
// 切句规则（与 SKILL.md 第五节一致）：
//   1. 按 。！？ 切；
//   2. 句末标点后紧跟的引号/括号（” ’ 」 』 ） ］ " ' ) ]）归入本句；
//   3. 【…】这类原文小标题单独成一句；
//   4. 去掉行首缩进（全角空格/制表符），句内文字与标点一字不改。

import { readFileSync } from 'node:fs'

const END = new Set(['。', '！', '？'])
const TAIL = new Set(['”', '’', '」', '』', '）', '］', ')', ']', '"', "'"])
const OPEN_BRACKET = new Set(['【', '【'])

function trimIndent(line) {
  // 去掉 BOM、行首全角空格 U+3000、普通空格、制表符；行尾空白
  return line.replace(/^\uFEFF/, '').replace(/^[\u3000\s]+/, '').replace(/[\u3000\s]+$/, '')
}

// 引号开合：处于引号内部时，句末标点不切句（整句引语算一句）
const OPEN = new Set(['“', '‘', '「', '『', '『', '（', '［', '(', '[', '〖'])

function splitSentences(para) {
  const out = []
  let buf = ''
  let depth = 0 // 引号嵌套深度
  const chars = Array.from(para)
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    buf += ch
    if (OPEN.has(ch)) { depth++; continue }
    if (TAIL.has(ch)) { depth = Math.max(0, depth - 1); continue }
    if (!END.has(ch)) continue
    // 引号内的句末标点不切；引号闭合后的句末标点才切
    if (depth > 0) continue
    // 句末标点后吃进紧跟的收尾引号/括号
    let j = i + 1
    while (j < chars.length && TAIL.has(chars[j])) {
      buf += chars[j]
      j++
    }
    i = j - 1
    out.push(buf)
    buf = ''
  }
  if (buf.trim()) out.push(buf)
  return out.map((s) => s.trim()).filter(Boolean)
}

function isHeading(s) {
  // 【和尚的生涯】 之类整句都是方头括号
  return /^【[^】]*】$/.test(s)
}

const args = process.argv.slice(2)
if (!args.length) {
  console.error('用法: node split_source.mjs <源txt> [--json]')
  process.exit(1)
}
const srcPath = args[0]
const asJson = args.includes('--json')

const raw = readFileSync(srcPath, 'utf8')
const lines = raw.split(/\r?\n/)

const paras = []
for (const line of lines) {
  const t = trimIndent(line)
  if (!t) continue
  if (t.startsWith('#')) continue // 源文的 `# 第二章 灾难` 章标题行跳过
  paras.push(t)
}

const result = []
let total = 0
paras.forEach((p, pi) => {
  const paraNo = pi + 1
  let sents
  if (isHeading(p)) sents = [p]
  else sents = splitSentences(p)
  sents.forEach((s, si) => {
    total++
    result.push({ id: `${paraNo}-${si + 1}`, para: paraNo, seq: si + 1, text: s, len: s.length })
  })
})

if (asJson) {
  console.log(JSON.stringify({ srcPath, paras: paras.length, sentences: total, items: result }, null, 2))
} else {
  for (const it of result) console.log(`[${it.id}] ${it.text}`)
  console.log(`\nTOTAL paras=${paras.length} sents=${total}`)
}
