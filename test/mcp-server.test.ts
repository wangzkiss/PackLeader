import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { MemoryStore } from '../src/core/memory.ts'
import { saveSettings } from '../src/core/settings.ts'
import {
  buildAcpMcpServers,
  buildCodexMcpConfigArgs,
  resolveBuiltinMcpServerCommand,
} from '../src/mcp-server.ts'

test('mcp-server: buildAcpMcpServers 与 buildCodexMcpConfigArgs 正确构造挂载配置', () => {
  const acpList = buildAcpMcpServers({
    dataDir: 'C:\\demo\\data',
    cwd: 'C:\\demo\\repo',
    userMcpServers: {
      kite: { command: 'kite-mcp.exe', args: ['--stdio'], env: { FOO: 'bar' } },
      remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } },
      disabledOne: { command: 'skip.exe', enabled: false },
    },
  })
  assert.equal(acpList.length, 3)
  assert.equal(acpList[0]?.name, 'packleader-plugins')
  assert.equal(acpList[1]?.name, 'kite')
  assert.deepEqual(acpList[1]?.env, [{ name: 'FOO', value: 'bar' }])
  assert.equal(acpList[2]?.type, 'http')
  assert.equal(acpList[2]?.name, 'remote')

  const codexArgs = buildCodexMcpConfigArgs({ dataDir: 'C:\\demo\\data', cwd: 'C:\\demo\\repo' })
  assert.ok(codexArgs.some((a) => a.startsWith('mcp_servers.packleader_plugins.command=')))
  assert.ok(codexArgs.some((a) => a.startsWith('mcp_servers.packleader_plugins.args=')))
})

test('mcp-server: 真实 Stdio 子进程支持 initialize / tools/list 按开关暴露插件 / tools/call 写入记忆', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pl-mcp-srv-'))
  const dataDir = join(base, 'data')
  const cwd = join(base, 'work')
  await saveSettings(dataDir, {
    skills: {
      knowledge: { enabled: true },
      'server-ops': { enabled: false },
    },
  })

  const { command, args } = resolveBuiltinMcpServerCommand(dataDir, cwd)
  const child = spawn(command, args, {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const rl = createInterface({ input: child.stdout })
  const pending = new Map<number, (v: Record<string, unknown>) => void>()
  rl.on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line) as Record<string, unknown>
    const id = Number(msg.id)
    const resolve = pending.get(id)
    if (resolve) {
      pending.delete(id)
      resolve(msg)
    }
  })

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timeout: ${method}`)), 10_000)
      pending.set(id, (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`)
    })

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } })
    const initRes = init.result as { serverInfo?: { name?: string } }
    assert.equal(initRes?.serverInfo?.name, 'packleader-plugins')

    const listed = await rpc(2, 'tools/list')
    const tools = ((listed.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name)
    assert.ok(tools.includes('knowledge'), '已启用的内置技能 knowledge 应暴露')
    assert.ok(tools.includes('remember'), '原生记忆工具 remember 应暴露')
    assert.ok(tools.includes('schedule_list'), '原生定时任务工具应暴露')
    assert.equal(tools.includes('server-ops'), false, '未启用的内置技能不应暴露')
    assert.equal(tools.includes('read'), false, '不重复暴露 CLI 自带的 read 基础工具')
    assert.equal(tools.includes('shell'), false, '不重复暴露 CLI 自带的 shell 基础工具')

    const called = await rpc(3, 'tools/call', {
      name: 'remember',
      arguments: { text: 'CLI 模式通过内置 MCP 成功写入的记忆' },
    })
    const callRes = called.result as { isError?: boolean; content?: Array<{ text?: string }> }
    assert.notEqual(callRes?.isError, true)
    assert.match(callRes?.content?.[0]?.text ?? '', /已记住|记住/)

    const mem = new MemoryStore(dataDir, cwd)
    const items = await mem.all()
    assert.ok(items.some((m) => m.text.includes('CLI 模式通过内置 MCP 成功写入的记忆')))
  } finally {
    rl.close()
    child.kill()
    await rm(base, { recursive: true, force: true })
  }
})
