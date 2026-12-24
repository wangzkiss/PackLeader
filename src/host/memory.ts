/**
 * Host 记忆管理命令处理器（memory-list / memory-add / memory-update / memory-delete / memory-dedupe）。
 */

import {
  GLOBAL_MEMORY_KEY,
  MemoryStore,
  listAllMemoryBuckets,
  memoryKey,
} from '../core/memory.ts'
import type { SendEvent } from './protocol.ts'

export interface MemoryCommandCtx {
  dataDir: string
  root: string
  memory: MemoryStore
  globalMemory: MemoryStore
  send: SendEvent
}

export async function handleMemoryCommand(
  cmd: Record<string, unknown>,
  ctx: MemoryCommandCtx,
): Promise<boolean> {
  const { dataDir, root, memory, globalMemory, send } = ctx
  const reqId = cmd.requestId ?? null
  const resolveStore = (key: string, scope = '', cwd = ''): MemoryStore => {
    if (scope === 'global' || key === GLOBAL_MEMORY_KEY) return globalMemory
    if (key) return key === memory.key ? memory : MemoryStore.forKey(dataDir, key, cwd || root)
    return memory
  }

  switch (cmd.cmd) {
    case 'memory-list': {
      try {
        const buckets = await listAllMemoryBuckets(dataDir, root)
        send({
          type: 'memory-list',
          requestId: reqId,
          currentCwd: root,
          currentKey: memoryKey(root),
          buckets,
        })
      } catch (e) {
        send({ type: 'memory-list', requestId: reqId, buckets: [], error: (e as Error).message })
      }
      return true
    }
    case 'memory-add': {
      const text = String(cmd.text ?? '').trim()
      const key = String(cmd.key ?? '').trim()
      const scope = String(cmd.scope ?? '').trim()
      const cwd = String(cmd.cwd ?? '').trim()
      try {
        if (!text) throw new Error('记忆内容不能为空')
        const item = await resolveStore(key, scope, cwd).add(text)
        const buckets = await listAllMemoryBuckets(dataDir, root)
        send({ type: 'memory-mutated', requestId: reqId, ok: true, action: 'add', item, buckets })
      } catch (e) {
        send({ type: 'memory-mutated', requestId: reqId, ok: false, action: 'add', error: (e as Error).message })
      }
      return true
    }
    case 'memory-update': {
      const key = String(cmd.key ?? '').trim()
      const id = String(cmd.id ?? '').trim()
      const text = String(cmd.text ?? '').trim()
      try {
        if (!key || !id || !text) throw new Error('缺少必要参数')
        const item = await resolveStore(key).update(id, text)
        if (!item) throw new Error('未找到该记忆条目')
        const buckets = await listAllMemoryBuckets(dataDir, root)
        send({ type: 'memory-mutated', requestId: reqId, ok: true, action: 'update', item, buckets })
      } catch (e) {
        send({ type: 'memory-mutated', requestId: reqId, ok: false, action: 'update', error: (e as Error).message })
      }
      return true
    }
    case 'memory-delete': {
      const key = String(cmd.key ?? '').trim()
      const ids = Array.isArray(cmd.ids) ? (cmd.ids as unknown[]).filter((x): x is string => typeof x === 'string') : []
      try {
        if (!key || !ids.length) throw new Error('缺少要删除的记忆 ID')
        const removed = await resolveStore(key).remove(ids)
        const buckets = await listAllMemoryBuckets(dataDir, root)
        send({ type: 'memory-mutated', requestId: reqId, ok: true, action: 'delete', removed, buckets })
      } catch (e) {
        send({ type: 'memory-mutated', requestId: reqId, ok: false, action: 'delete', error: (e as Error).message })
      }
      return true
    }
    case 'memory-dedupe': {
      const key = String(cmd.key ?? '').trim()
      try {
        if (!key) throw new Error('缺少记忆分区 key')
        const res = await resolveStore(key).dedupe()
        const buckets = await listAllMemoryBuckets(dataDir, root)
        send({ type: 'memory-mutated', requestId: reqId, ok: true, action: 'dedupe', ...res, buckets })
      } catch (e) {
        send({ type: 'memory-mutated', requestId: reqId, ok: false, action: 'dedupe', error: (e as Error).message })
      }
      return true
    }
    default:
      return false
  }
}
