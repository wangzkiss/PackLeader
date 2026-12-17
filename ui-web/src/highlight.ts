/**
 * 轻量零依赖代码语法高亮器：按行切分 Token，支持 TS/JS/TSX/PY/CS/Java/Go/Rust/JSON/CSS/HTML/SQL/Shell/YAML/MD。
 */

export type TokenKind =
  | 'plain'
  | 'kw'
  | 'str'
  | 'num'
  | 'com'
  | 'fn'
  | 'type'
  | 'const'
  | 'tag'
  | 'attr'
  | 'op'

export interface CodeToken {
  kind: TokenKind
  text: string
}

const KW_C_LIKE = new Set([
  'import', 'export', 'from', 'default', 'as', 'type', 'interface', 'enum', 'class', 'extends', 'implements',
  'function', 'const', 'let', 'var', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
  'continue', 'try', 'catch', 'finally', 'throw', 'new', 'typeof', 'instanceof', 'in', 'of', 'async', 'await',
  'yield', 'void', 'null', 'undefined', 'true', 'false', 'this', 'super', 'public', 'private', 'protected',
  'static', 'readonly', 'abstract', 'override', 'sealed', 'internal', 'using', 'namespace', 'struct', 'record',
  'out', 'ref', 'params', 'package', 'func', 'defer', 'go', 'chan', 'select', 'map', 'range', 'fn', 'pub',
  'mod', 'use', 'impl', 'trait', 'match', 'mut', 'where', 'crate', 'self', 'Self', 'final', 'synchronized',
])

const KW_PY = new Set([
  'import', 'from', 'as', 'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'break', 'continue',
  'try', 'except', 'finally', 'raise', 'with', 'pass', 'yield', 'lambda', 'and', 'or', 'not', 'in', 'is',
  'None', 'True', 'False', 'async', 'await', 'global', 'nonlocal', 'assert', 'del',
])

const KW_SQL = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AS', 'AND', 'OR', 'NOT', 'IN',
  'IS', 'NULL', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'INSERT', 'INTO', 'VALUES', 'UPDATE',
  'SET', 'DELETE', 'CREATE', 'TABLE', 'INDEX', 'DROP', 'ALTER', 'ADD', 'DISTINCT', 'UNION', 'ALL', 'CASE',
  'WHEN', 'THEN', 'ELSE', 'END', 'ASC', 'DESC', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX',
])

const KW_SH = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac', 'function', 'return',
  'export', 'local', 'param', 'try', 'catch', 'finally', 'throw', 'foreach', 'switch', 'true', 'false',
])

export function detectLang(ext: string): string {
  const e = ext.toLowerCase().replace(/^\./, '')
  if (['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].includes(e)) return 'ts'
  if (['py', 'pyw'].includes(e)) return 'py'
  if (['cs', 'java', 'kt', 'kts', 'go', 'rs', 'c', 'cpp', 'cc', 'h', 'hpp', 'php', 'swift'].includes(e)) return 'clike'
  if (e === 'json' || e === 'jsonc') return 'json'
  if (e === 'css' || e === 'scss' || e === 'less') return 'css'
  if (['html', 'htm', 'xml', 'svg', 'vue'].includes(e)) return 'html'
  if (e === 'sql') return 'sql'
  if (['sh', 'bash', 'zsh', 'ps1', 'psm1', 'bat', 'cmd'].includes(e)) return 'sh'
  if (e === 'yml' || e === 'yaml') return 'yaml'
  if (e === 'md' || e === 'markdown') return 'md'
  return 'plain'
}

export function highlightLines(content: string, ext: string): CodeToken[][] {
  const lang = detectLang(ext)
  const rawLines = content.split(/\r?\n/)
  if (lang === 'plain') {
    return rawLines.map((line) => (line ? [{ kind: 'plain', text: line }] : []))
  }

  let inBlockComment = false
  return rawLines.map((line) => {
    if (!line) return []
    if (lang === 'md') return tokenizeMarkdownLine(line)
    if (lang === 'json') return tokenizeJsonLine(line)
    if (lang === 'yaml') return tokenizeYamlLine(line)
    if (lang === 'html') return tokenizeHtmlLine(line)
    const res = tokenizeCodeLine(line, lang, inBlockComment)
    inBlockComment = res.inBlockComment
    return res.tokens
  })
}

function tokenizeMarkdownLine(line: string): CodeToken[] {
  if (/^\s*#{1,6}\s/.test(line)) return [{ kind: 'kw', text: line }]
  if (/^\s*```/.test(line)) return [{ kind: 'type', text: line }]
  if (/^\s*>\s?/.test(line)) return [{ kind: 'com', text: line }]
  if (/^\s*[-*+]\s/.test(line)) {
    const m = /^(\s*[-*+]\s)(.*)$/.exec(line)!
    return [{ kind: 'op', text: m[1]! }, { kind: 'plain', text: m[2]! }]
  }
  return [{ kind: 'plain', text: line }]
}

function tokenizeJsonLine(line: string): CodeToken[] {
  const out: CodeToken[] = []
  let i = 0
  while (i < line.length) {
    const ch = line[i]!
    if (ch === '"') {
      let j = i + 1
      while (j < line.length) {
        if (line[j] === '\\') { j += 2; continue }
        if (line[j] === '"') { j++; break }
        j++
      }
      const text = line.slice(i, j)
      const rest = line.slice(j)
      const isKey = /^\s*:/.test(rest)
      out.push({ kind: isKey ? 'attr' : 'str', text })
      i = j
      continue
    }
    if (/[-\d]/.test(ch)) {
      const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(line.slice(i))
      if (m) {
        out.push({ kind: 'num', text: m[0] })
        i += m[0].length
        continue
      }
    }
    const kw = /^(?:true|false|null)\b/.exec(line.slice(i))
    if (kw) {
      out.push({ kind: 'kw', text: kw[0] })
      i += kw[0].length
      continue
    }
    const start = i
    i++
    while (i < line.length && line[i] !== '"' && !/[-\dtfn]/.test(line[i]!)) i++
    out.push({ kind: 'plain', text: line.slice(start, i) })
  }
  return out
}

function tokenizeYamlLine(line: string): CodeToken[] {
  if (/^\s*#/.test(line)) return [{ kind: 'com', text: line }]
  const m = /^(\s*-?\s*)([^:#\s][^:#]*?)(:\s*)(.*)$/.exec(line)
  if (m) {
    const out: CodeToken[] = []
    if (m[1]) out.push({ kind: 'plain', text: m[1] })
    out.push({ kind: 'attr', text: m[2]! })
    out.push({ kind: 'op', text: m[3]! })
    const val = m[4] ?? ''
    if (val) {
      if (/^(?:true|false|null|~)$/i.test(val.trim())) out.push({ kind: 'kw', text: val })
      else if (/^-?\d+(?:\.\d+)?$/.test(val.trim())) out.push({ kind: 'num', text: val })
      else out.push({ kind: 'str', text: val })
    }
    return out
  }
  return [{ kind: 'plain', text: line }]
}

function tokenizeHtmlLine(line: string): CodeToken[] {
  const out: CodeToken[] = []
  let i = 0
  while (i < line.length) {
    if (line.startsWith('<!--', i)) {
      const end = line.indexOf('-->', i + 4)
      const j = end >= 0 ? end + 3 : line.length
      out.push({ kind: 'com', text: line.slice(i, j) })
      i = j
      continue
    }
    if (line[i] === '<') {
      const m = /^<\/?[A-Za-z][\w:-]*/.exec(line.slice(i))
      if (m) {
        out.push({ kind: 'tag', text: m[0] })
        i += m[0].length
        continue
      }
    }
    if (line[i] === '"' || line[i] === "'") {
      const q = line[i]!
      let j = i + 1
      while (j < line.length && line[j] !== q) j++
      if (j < line.length) j++
      out.push({ kind: 'str', text: line.slice(i, j) })
      i = j
      continue
    }
    const start = i
    i++
    while (i < line.length && line[i] !== '<' && line[i] !== '"' && line[i] !== "'") i++
    out.push({ kind: 'plain', text: line.slice(start, i) })
  }
  return out
}

function tokenizeCodeLine(
  line: string,
  lang: string,
  inBlockComment: boolean,
): { tokens: CodeToken[]; inBlockComment: boolean } {
  const out: CodeToken[] = []
  const kwSet = lang === 'py' ? KW_PY : lang === 'sql' ? KW_SQL : lang === 'sh' ? KW_SH : KW_C_LIKE
  const hashComment = lang === 'py' || lang === 'sh'
  const dashComment = lang === 'sql'
  let i = 0

  while (i < line.length) {
    if (inBlockComment) {
      const end = line.indexOf('*/', i)
      if (end < 0) {
        out.push({ kind: 'com', text: line.slice(i) })
        return { tokens: out, inBlockComment: true }
      }
      out.push({ kind: 'com', text: line.slice(i, end + 2) })
      i = end + 2
      inBlockComment = false
      continue
    }

    const ch = line[i]!
    const next = line[i + 1] ?? ''

    // Comments
    if ((ch === '/' && next === '/') || (hashComment && ch === '#') || (dashComment && ch === '-' && next === '-')) {
      out.push({ kind: 'com', text: line.slice(i) })
      break
    }
    if (ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2)
      if (end < 0) {
        out.push({ kind: 'com', text: line.slice(i) })
        return { tokens: out, inBlockComment: true }
      }
      out.push({ kind: 'com', text: line.slice(i, end + 2) })
      i = end + 2
      continue
    }

    // Strings
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1
      while (j < line.length) {
        if (line[j] === '\\') { j += 2; continue }
        if (line[j] === ch) { j++; break }
        j++
      }
      out.push({ kind: 'str', text: line.slice(i, j) })
      i = j
      continue
    }

    // Numbers
    if (/\d/.test(ch)) {
      const m = /^(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)/.exec(line.slice(i))
      if (m) {
        out.push({ kind: 'num', text: m[0] })
        i += m[0].length
        continue
      }
    }

    // Identifiers & keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j]!)) j++
      const word = line.slice(i, j)
      const kwTest = lang === 'sql' ? word.toUpperCase() : word
      if (kwSet.has(kwTest)) {
        out.push({ kind: 'kw', text: word })
      } else if (/^[A-Z][A-Z0-9_]{2,}$/.test(word)) {
        out.push({ kind: 'const', text: word })
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
        out.push({ kind: 'type', text: word })
      } else if (line[j] === '(') {
        out.push({ kind: 'fn', text: word })
      } else {
        out.push({ kind: 'plain', text: word })
      }
      i = j
      continue
    }

    // Punctuation / whitespace
    const start = i
    i++
    while (
      i < line.length &&
      !/[A-Za-z0-9_$"'`/#-]/.test(line[i]!)
    ) {
      i++
    }
    out.push({ kind: 'plain', text: line.slice(start, i) })
  }

  return { tokens: out, inBlockComment }
}
