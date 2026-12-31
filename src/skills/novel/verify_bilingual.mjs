// verify_bilingual.mjs — 校验「逐句三层」双语精读章节
// 用法: node verify_bilingual.mjs <源txt> <章节md> [--strict]
//
// 支持两种句块写法（自动识别）：
//   A. 有编号（旧）：### §N + #### N-M 标题
//   B. 无编号（新，推荐）：中文原句 → > 英译 → **词汇精解** 三层，句间空行，段落间用 --- 分隔
//      正文里不出现任何 §N / N-M 序号
//
// 检查：
//   1. 句块数 = 源文切分句数
//   2. 中文逐句比对源文：0 差异（逐字一致）
//   3. 每个句块有 1 条英文译文（> 开头）
//   4. 每个块有 **词汇精解** 且有效英文实词覆盖率 ≥ 70%（极短句至少覆盖全部实词）
// 退出码：0 = 全通过；1 = 有硬错误

import { readFileSync } from 'node:fs'

const END = new Set(['。', '！', '？'])
const TAIL = new Set(['”', '’', '」', '』', '）', '］', ')', ']', '"', "'"])

function trimIndent(line) {
  return line.replace(/^\uFEFF/, '').replace(/^[\u3000\s]+/, '').replace(/[\u3000\s]+$/, '')
}

// 引号开合：处于引号内部时，句末标点不切句（整句引语算一句）
const OPEN = new Set(['“', '‘', '「', '『', '（', '［', '(', '[', '〖'])

function splitSentences(para) {
  const out = []
  let buf = ''
  let depth = 0
  const chars = Array.from(para)
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    buf += ch
    if (OPEN.has(ch)) { depth++; continue }
    if (TAIL.has(ch)) { depth = Math.max(0, depth - 1); continue }
    if (!END.has(ch)) continue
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

function sourceSentences(srcPath) {
  const paras = []
  for (const line of readFileSync(srcPath, 'utf8').split(/\r?\n/)) {
    const t = trimIndent(line)
    if (!t || t.startsWith('#')) continue
    paras.push(t)
  }
  const out = []
  paras.forEach((p, pi) => {
    const sents = /^【[^】]*】$/.test(p) ? [p] : splitSentences(p)
    sents.forEach((s, si) => out.push({ id: `${pi + 1}-${si + 1}`, text: s }))
  })
  return { paraCount: paras.length, items: out }
}

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const strict = process.argv.includes('--strict')
if (args.length < 2) {
  console.error('用法: node verify_bilingual.mjs <源txt> <章节md>')
  process.exit(1)
}

const src = sourceSentences(args[0])
const mdLines = readFileSync(args[1], 'utf8').split(/\r?\n/)

// 跳过 frontmatter
let start = 0
if (mdLines[0] && mdLines[0].trim() === '---') {
  for (let i = 1; i < Math.min(40, mdLines.length); i++) {
    if (mdLines[i].trim() === '---') {
      start = i + 1
      break
    }
  }
}

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'as', 'into', 'onto',
  'and', 'or', 'but', 'nor', 'so', 'yet', 'if', 'than', 'then',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did', 'have', 'has', 'had',
  'it', 'its', 'he', 'him', 'his', 'she', 'her', 'hers', 'they', 'them', 'their',
  'we', 'us', 'our', 'you', 'your', 'i', 'me', 'my',
  'this', 'that', 'these', 'those', 'there', 'here', 'not', 'no', 'yes',
])

function extractContentWords(text) {
  const set = new Set()
  const matches = (text || '').toLowerCase().match(/[a-z]+(?:['’-][a-z]+)*/g) || []
  for (const raw of matches) {
    const w = raw.replace(/^['’-]+|['’-]+$/g, '')
    if (w.length <= 1 || STOP_WORDS.has(w)) continue
    set.add(w)
  }
  return set
}

function countVocabCoveredWords(vocabLines) {
  let covered = 0
  for (const line of vocabLines) {
    const bold = /\*\*([^*]+)\*\*/.exec(line)
    const target = bold ? bold[1] : line.replace(/^[-*•]\s+/, '').split(/[（(—\-|｜]/)[0]
    const words = extractContentWords(target)
    covered += Math.max(1, words.size)
  }
  return covered
}

/** @type {{id:string, cn:string[], en:string[], vocab:number, vocabLines:string[], hasVocabHead:boolean}[]} */
const blocks = []
let cur = null
let mode = 'idle'

function newBlock(id) {
  cur = { id: id || String(blocks.length + 1), cn: [], en: [], vocab: 0, vocabLines: [], hasVocabHead: false }
  blocks.push(cur)
  mode = 'cn'
}

for (let i = start; i < mdLines.length; i++) {
  const t = mdLines[i].trim()
  if (t.startsWith('## 本章精读小结') || t.startsWith('## 精读小结')) break

  // ---- 旧格式：编号标题 ----
  const mId = /^####\s+(\S+)\s*$/.exec(t)
  if (mId) {
    newBlock(mId[1])
    continue
  }
  if (t.startsWith('### ')) continue
  if (t === '') continue
  if (t === '---') continue
  if (t.startsWith('# ')) continue
  if (t.startsWith('**词汇精解**')) {
    if (!cur) continue
    cur.hasVocabHead = true
    mode = 'vocab'
    continue
  }
  // ---- 没有任何块时的正文行：新格式的第一句 ----
  if (!cur) {
    if (t.startsWith('>') || t.startsWith('- ') || t.startsWith('* ') || t.startsWith('|')) continue
    newBlock()
    cur.cn.push(t)
    continue
  }
  // ---- 词条区 ----
  if (mode === 'vocab') {
    if (t.startsWith('- ') || t.startsWith('* ')) { cur.vocab++; cur.vocabLines.push(t); continue }
    if (t.startsWith('>') || t.startsWith('|') || t.startsWith('***')) continue
    // 词条区之后又出现正文行 = 下一个句块（无编号格式）
    newBlock()
    cur.cn.push(t)
    continue
  }
  if (t.startsWith('> ')) {
    cur.en.push(t.slice(2).trim())
    continue
  }
  if (t.startsWith('|') || t.startsWith('***')) continue
  // 正文中文行
  if (mode === 'cn' || mode === 'en') {
    cur.cn.push(t)
    mode = 'cn'
  }
}

// ---- 报告 ----
console.log(`源文: ${src.paraCount} 段 / ${src.items.length} 句`)
console.log(`章节: ${blocks.length} 个句块`)

let errs = 0
const diff = []
for (let i = 0; i < src.items.length; i++) {
  const b = blocks[i]
  if (!b) {
    diff.push({ i: i + 1, why: '缺句块', src: src.items[i].text })
    continue
  }
  const cn = b.cn.join('')
  if (cn !== src.items[i].text) {
    diff.push({ i: i + 1, why: '中文不一致', src: src.items[i].text, got: cn })
  }
}

let noEn = 0
let noVocab = 0
let thinVocab = 0
let totalVocab = 0
const thinDetails = []
for (let bi = 0; bi < blocks.length; bi++) {
  const b = blocks[bi]
  if (b.en.length === 0) noEn++
  if (!b.hasVocabHead) {
    noVocab++
  } else {
    const enWords = extractContentWords(b.en.join(' '))
    const covered = countVocabCoveredWords(b.vocabLines)
    const required = enWords.size <= 2 ? Math.max(1, enWords.size) : Math.max(2, Math.ceil(enWords.size * 0.7))
    if (covered < required) {
      thinVocab++
      if (thinDetails.length < 10) {
        thinDetails.push(`句[${bi + 1}] 覆盖 ${covered}/${enWords.size} 实词（需 ≥${required}，当前 ${b.vocab} 条）`)
      }
    }
  }
  totalVocab += b.vocab
}

if (diff.length) {
  diff.slice(0, 12).forEach((d) => {
    console.log(`\n✗ 句[${d.i}] ${d.why}`)
    console.log(`   源: ${d.src}`)
    if (d.got !== undefined) console.log(`   md: ${d.got}`)
  })
}
if (diff.length > 12) console.log(`…（还有 ${diff.length - 12} 处）`)

if (thinDetails.length) {
  console.log('\n词条覆盖率不足（需 ≥70% 有效实词）：')
  thinDetails.forEach((line) => console.log(`  - ${line}`))
  if (thinVocab > thinDetails.length) console.log(`  …（还有 ${thinVocab - thinDetails.length} 句）`)
}

const checks = [
  ['句块数 == 源文句数', blocks.length === src.items.length, `${blocks.length} vs ${src.items.length}`],
  ['中文逐句一致', diff.length === 0, `${diff.length} 处不一致`],
  ['每块有英文译文', noEn === 0, `${noEn} 块缺译文`],
  ['每块有词汇精解', noVocab === 0, `${noVocab} 块缺标题`],
  ['每块实词覆盖 ≥70%', thinVocab === 0, `${thinVocab} 块覆盖不足`],
]

console.log('')
for (const [name, ok, note] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}  (${note})`)
  if (!ok) errs++
}
console.log(`\n词条合计 ${totalVocab}（均 ${(totalVocab / Math.max(1, blocks.length)).toFixed(1)} 条/句）`)

if (strict && errs > 0) process.exit(1)
process.exit(errs > 0 ? 1 : 0)
