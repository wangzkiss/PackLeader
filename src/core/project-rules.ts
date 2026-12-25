/**
 * 项目级规范与自定义指令自动发现：
 *   1. 全局用户指令：`<dataDir>/AGENTS.md`
 *   2. 仓库级指令：沿工作目录向上至 Git 根依次发现 `AGENTS.md`（兼容 `CLAUDE.md`）
 *   3. 规则目录：`<root>/.packleader/rules/*.md`（支持 Frontmatter `globs` / `alwaysApply` / `description`）
 *   4. 自定义斜杠命令：`<root>/.packleader/commands/*.md` 与 `<dataDir>/commands/*.md`
 *
 * 输出经 `context/snapshot` 哈希去重注入运行时上下文，不破坏静态 `systemPrompt` 的 Prompt Cache 命中。
 */

import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'

export interface RuleDoc {
  source: string
  path: string
  description?: string
  globs?: string[]
  alwaysApply: boolean
  content: string
}

export interface CustomCommandDef {
  name: string
  description: string
  path: string
  content: string
}

const DEFAULT_MAX_FILE_CHARS = 6_000
const DEFAULT_MAX_TOTAL_CHARS = 16_000

/** 解析 Markdown 顶部极简 YAML Frontmatter（零依赖） */
export function parseFrontmatter(raw: string): {
  meta: Record<string, string | boolean | string[]>
  body: string
} {
  const clean = raw.replace(/^\uFEFF/, '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(clean)
  if (!m) return { meta: {}, body: clean.trim() }
  const meta: Record<string, string | boolean | string[]> = {}
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (!kv) continue
    const key = kv[1]!.trim()
    const val = kv[2]!.trim()
    if (!val) continue
    if (val === 'true') meta[key] = true
    else if (val === 'false') meta[key] = false
    else if (val.startsWith('[') && val.endsWith(']')) {
      meta[key] = val
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean)
    } else {
      meta[key] = val.replace(/^["']|["']$/g, '')
    }
  }
  return { meta, body: m[2]!.trim() }
}

function clipText(s: string, max: number): string {
  if (s.length <= max) return s
  return `${s.slice(0, max).trimEnd()}\n…（已截断，完整内容见原文件）`
}

/** 从工作区向上收集至 Git 根目录（最多 4 层）的目录链（父 → 子） */
function ancestorChainToGitRoot(root: string): string[] {
  const chain: string[] = []
  let cur = resolve(root)
  for (let i = 0; i < 4; i++) {
    chain.unshift(cur)
    if (existsSync(join(cur, '.git'))) break
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return chain
}

/** 发现当前工作区与全局生效的所有项目指令与规则文档 */
export async function discoverProjectRules(opts: {
  root: string
  dataDir?: string
  maxFileChars?: number
}): Promise<RuleDoc[]> {
  const maxFileChars = opts.maxFileChars ?? DEFAULT_MAX_FILE_CHARS
  const docs: RuleDoc[] = []
  const seenPaths = new Set<string>()
  const pushFile = async (filePath: string, source: string, parseRuleMeta = false): Promise<void> => {
    const norm = process.platform === 'win32' ? resolve(filePath).toLowerCase() : resolve(filePath)
    if (seenPaths.has(norm)) return
    let raw = ''
    try {
      raw = await readFile(filePath, 'utf8')
    } catch {
      return
    }
    const { meta, body } = parseRuleMeta ? parseFrontmatter(raw) : { meta: {}, body: raw.replace(/^\uFEFF/, '').trim() }
    if (!body) return
    seenPaths.add(norm)
    const globs = Array.isArray(meta.globs)
      ? meta.globs
      : typeof meta.globs === 'string' && meta.globs
        ? meta.globs.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined
    const alwaysApply = meta.alwaysApply === true || !globs?.length
    docs.push({
      source,
      path: resolve(filePath),
      description: typeof meta.description === 'string' ? meta.description : undefined,
      globs,
      alwaysApply,
      content: clipText(body, maxFileChars),
    })
  }

  // 1) 全局用户指令
  if (opts.dataDir) {
    await pushFile(join(opts.dataDir, 'AGENTS.md'), 'global:AGENTS.md')
  }

  // 2) 仓库级 AGENTS.md / CLAUDE.md（父目录优先，子目录覆盖补充）
  const rootAbs = resolve(opts.root)
  for (const dir of ancestorChainToGitRoot(rootAbs)) {
    const ag = join(dir, 'AGENTS.md')
    const cl = join(dir, 'CLAUDE.md')
    const labelPrefix = dir === rootAbs ? '' : `${relative(rootAbs, dir) || '.'}/`
    if (existsSync(ag)) {
      await pushFile(ag, `${labelPrefix}AGENTS.md`)
    } else if (existsSync(cl)) {
      await pushFile(cl, `${labelPrefix}CLAUDE.md`)
    }
  }

  // 3) 项目规则目录 <root>/.packleader/rules/*.md
  const rulesDir = join(rootAbs, '.packleader', 'rules')
  try {
    const names = (await readdir(rulesDir)).filter((n) => n.toLowerCase().endsWith('.md')).sort()
    for (const name of names) {
      await pushFile(join(rulesDir, name), `.packleader/rules/${name}`, true)
    }
  } catch {
    /* 无 rules 目录 */
  }

  return docs
}

/** 将发现的项目规范格式化为可注入 runtimeContext 的文本 */
export async function formatProjectRulesContext(opts: {
  root: string
  dataDir?: string
  maxTotalChars?: number
}): Promise<string> {
  const docs = await discoverProjectRules(opts)
  if (!docs.length) return ''
  const budget = opts.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS
  const alwaysBlocks: string[] = []
  const scopedIndex: string[] = []
  let used = 0

  for (const d of docs) {
    if (!d.alwaysApply && d.globs?.length) {
      scopedIndex.push(`- ${d.source}（适用：${d.globs.join(', ')}${d.description ? `；${d.description}` : ''}）`)
      continue
    }
    const header = `### 规范：${d.source}`
    const block = `${header}\n${d.content}`
    if (used + block.length > budget) {
      const remain = Math.max(0, budget - used - header.length - 40)
      if (remain > 200) alwaysBlocks.push(`${header}\n${clipText(d.content, remain)}`)
      break
    }
    alwaysBlocks.push(block)
    used += block.length
  }

  const sections: string[] = []
  if (alwaysBlocks.length) {
    sections.push(`项目与用户指令（自动加载）：\n\n${alwaysBlocks.join('\n\n')}`)
  }
  if (scopedIndex.length) {
    sections.push(`条件触发规则（修改匹配路径前请先 read 查阅）：\n${scopedIndex.join('\n')}`)
  }
  return sections.join('\n\n')
}

/** 发现自定义斜杠命令（<root>/.packleader/commands/*.md 与 <dataDir>/commands/*.md） */
export async function discoverCustomCommands(opts: {
  root: string
  dataDir?: string
}): Promise<CustomCommandDef[]> {
  const map = new Map<string, CustomCommandDef>()
  const scan = async (dir: string) => {
    let names: string[] = []
    try {
      names = (await readdir(dir)).filter((n) => n.toLowerCase().endsWith('.md')).sort()
    } catch {
      return
    }
    for (const file of names) {
      const name = basename(file, '.md').trim().toLowerCase()
      if (!name || !/^[a-z0-9_-]+$/i.test(name)) continue
      try {
        const raw = await readFile(join(dir, file), 'utf8')
        const { meta, body } = parseFrontmatter(raw)
        if (!body) continue
        const firstLine = body.split(/\r?\n/).find((l) => l.trim())?.replace(/^#+\s*/, '').slice(0, 80) ?? ''
        map.set(name, {
          name,
          description: (typeof meta.description === 'string' && meta.description) || firstLine || `自定义命令 /${name}`,
          path: join(dir, file),
          content: body,
        })
      } catch {
        /* ignore */
      }
    }
  }
  if (opts.dataDir) await scan(join(opts.dataDir, 'commands'))
  await scan(join(resolve(opts.root), '.packleader', 'commands'))
  return [...map.values()]
}

/**
 * 若用户输入形如 `/cmd` 或 `/cmd arg1 arg2` 且命中自定义斜杠命令，展开为完整提示词。
 * 支持模板中的 `$ARGUMENTS` 占位符；若模板未写占位符且用户带了参数，则自动附在末尾。
 */
export function expandCustomCommand(
  input: string,
  commands: CustomCommandDef[],
): { command: CustomCommandDef; expanded: string } | null {
  const m = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(input.trim())
  if (!m) return null
  const name = m[1]!.toLowerCase()
  const argText = (m[2] ?? '').trim()
  const cmd = commands.find((c) => c.name === name)
  if (!cmd) return null
  let expanded = cmd.content
  if (expanded.includes('$ARGUMENTS')) {
    expanded = expanded.replace(/\$ARGUMENTS/g, argText)
  } else if (argText) {
    expanded = `${expanded}\n\n附加参数：\n${argText}`
  }
  return { command: cmd, expanded: expanded.trim() }
}
