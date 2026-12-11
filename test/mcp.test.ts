import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  McpManager,
  cleanMcpServers,
  formatMcpConfigJson,
  mcpToolName,
  normalizeInputSchema,
} from '../src/core/mcp.ts'
import { loadSettings, saveSettings } from '../src/core/settings.ts'
import { createDefaultTools } from '../src/tools/index.ts'

/** 构造一个微型 Mock MCP Stdio Server 脚本（支持 ndjson / lsp 两种帧格式） */
const MOCK_MCP_SERVER_JS = `
const mode = process.argv.includes('--lsp') ? 'lsp' : 'ndjson'
const clientFlagIdx = process.argv.indexOf('--client')
const clientArg = clientFlagIdx >= 0 ? process.argv[clientFlagIdx + 1] : ''

function sendMsg(obj) {
  const s = JSON.stringify(obj)
  if (mode === 'lsp') {
    const bytes = Buffer.byteLength(s, 'utf8')
    process.stdout.write('Content-Length: ' + bytes + '\\r\\n\\r\\n' + s)
  } else {
    process.stdout.write(s + '\\n')
  }
}

// 故意先吐一行非 JSON 启动横幅，验证客户端能安全忽略
if (mode === 'ndjson') process.stdout.write('Mock MCP Server ready\\n')

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.method === 'initialize') {
      sendMsg({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-kite', version: '1.0.0' },
        },
      })
    } else if (msg.method === 'tools/list') {
      const cursor = msg.params && msg.params.cursor
      if (!cursor) {
        sendMsg({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'echo',
                description: '回显消息并带上 --client 参数',
                inputSchema: {
                  type: 'object',
                  properties: { text: { type: 'string' } },
                  required: ['text'],
                },
                annotations: { readOnlyHint: true },
              },
            ],
            nextCursor: 'page2',
          },
        })
      } else {
        sendMsg({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'fail_demo',
                description: '返回 isError',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          },
        })
      }
    } else if (msg.method === 'tools/call') {
      const name = msg.params && msg.params.name
      const args = (msg.params && msg.params.arguments) || {}
      if (name === 'echo') {
        sendMsg({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [
              { type: 'text', text: 'echo:' + (args.text || '') + '|client=' + clientArg },
            ],
          },
        })
      } else if (name === 'fail_demo') {
        sendMsg({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'simulated mcp error' }],
          },
        })
      }
    }
  }
})
`

describe('MCP 配置清洗与持久化', () => {
  it('兼容标准 mcpServers 嵌套结构与直接对象结构', () => {
    const standard = cleanMcpServers({
      mcpServers: {
        kite: {
          command: 'C:\\Users\\2025\\AppData\\Local\\Kite\\kite-mcp.exe',
          args: ['--client', 'claude-code'],
        },
      },
    })
    assert.ok(standard?.kite)
    assert.equal(standard.kite.command, 'C:\\Users\\2025\\AppData\\Local\\Kite\\kite-mcp.exe')
    assert.deepEqual(standard.kite.args, ['--client', 'claude-code'])

    const flat = cleanMcpServers({
      remote: { url: 'http://127.0.0.1:8080/mcp', headers: { Authorization: 'Bearer abc' } },
    })
    assert.equal(flat?.remote?.url, 'http://127.0.0.1:8080/mcp')
    assert.equal(flat?.remote?.headers?.Authorization, 'Bearer abc')
  })

  it('saveSettings / loadSettings 正确落盘与清空 mcpServers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pl-mcp-cfg-'))
    try {
      await saveSettings(dir, {
        mcpServers: {
          kite: { command: 'kite-mcp.exe', args: ['--client', 'claude-code'] },
        },
      })
      const loaded = await loadSettings(dir)
      assert.deepEqual(loaded.mcpServers?.kite, {
        command: 'kite-mcp.exe',
        args: ['--client', 'claude-code'],
      })
      assert.match(formatMcpConfigJson(loaded.mcpServers), /"mcpServers"/)

      // 清空
      await saveSettings(dir, { mcpServers: {} })
      const cleared = await loadSettings(dir)
      assert.equal(cleared.mcpServers, undefined)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('mcpToolName 清洗特殊字符且限制在 64 字符以内', () => {
    assert.equal(mcpToolName('kite', 'run-cmd'), 'mcp__kite__run-cmd')
    assert.equal(mcpToolName('my.server', 'a/b c'), 'mcp__my_server__a_b_c')
    const longName = mcpToolName('very-long-server-name-1234567890', 'very-long-tool-name-abcdefghijklmnopqrstuvwxyz-1234567890')
    assert.ok(longName.length <= 64, `length=${longName.length}`)
    assert.deepEqual(normalizeInputSchema(null), { type: 'object', properties: {} })
  })
})

describe('McpManager 与 Stdio 协议端到端', () => {
  it('支持 NDJSON 帧、分页 tools/list、工具调用、isError 与热更新', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pl-mcp-run-'))
    const script = join(dir, 'mock-mcp.cjs')
    await writeFile(script, MOCK_MCP_SERVER_JS, 'utf8')
    const manager = new McpManager()
    try {
      const statuses = await manager.sync({
        kite: {
          command: process.execPath,
          args: [script, '--client', 'claude-code'],
        },
      })
      assert.equal(statuses.length, 1)
      assert.equal(statuses[0]!.status, 'connected')
      assert.equal(statuses[0]!.tools.length, 2)

      // 注册进 ToolRegistry
      const registry = createDefaultTools({ root: dir, dataDir: dir, mcp: manager })
      const echoTool = registry.get('mcp__kite__echo')
      assert.ok(echoTool)
      assert.equal(echoTool.permission, 'read')
      const out = await echoTool.run(
        { root: dir, spillDir: dir, dataDir: dir, maxOutputBytes: 65536, readFiles: new Set() },
        { text: 'hello' },
      )
      assert.equal(out.content, 'echo:hello|client=claude-code')

      // isError 抛出可读异常
      const failTool = registry.get('mcp__kite__fail_demo')
      assert.ok(failTool)
      await assert.rejects(
        () => failTool.run({ root: dir, spillDir: dir, dataDir: dir, maxOutputBytes: 65536, readFiles: new Set() }, {}),
        /simulated mcp error/,
      )

      // 禁用后不再暴露工具
      const disabled = await manager.sync({
        kite: {
          command: process.execPath,
          args: [script, '--client', 'claude-code'],
          enabled: false,
        },
      })
      assert.equal(disabled[0]!.status, 'disabled')
      assert.equal(manager.tools().length, 0)
    } finally {
      await manager.closeAll()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('兼容 Content-Length LSP 帧格式', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pl-mcp-lsp-'))
    const script = join(dir, 'mock-mcp.cjs')
    await writeFile(script, MOCK_MCP_SERVER_JS, 'utf8')
    const manager = new McpManager()
    try {
      const statuses = await manager.sync({
        lspkit: {
          command: process.execPath,
          args: [script, '--lsp', '--client', 'packleader'],
        },
      })
      assert.equal(statuses[0]!.status, 'connected')
      assert.equal(statuses[0]!.tools.length, 2)
      const echo = manager.tools().find((t) => t.name === 'mcp__lspkit__echo')
      assert.ok(echo)
      const res = await echo.run(
        { root: dir, spillDir: dir, dataDir: dir, maxOutputBytes: 65536, readFiles: new Set() },
        { text: '你好世界' },
      )
      assert.equal(res.content, 'echo:你好世界|client=packleader')
    } finally {
      await manager.closeAll()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
