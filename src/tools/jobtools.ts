/** job_output / job_list / job_kill：后台作业三件套（配合 shell background） */
import type { Tool } from '../core/tools.ts'
import type { JobManager } from './jobs.ts'

export function createJobTools(jobs: JobManager): Tool[] {
  return [
    {
      name: 'job_output',
      description:
        '读一个后台作业（shell background 启动的）自 cursor 字节游标之后的新输出，并报告是否已结束与退出码。要等下一段输出用 wait_ms；要一口气等到跑完用 until_exit=true（最多等 4 分钟）。游标从 0 开始，回执里的 next 就是下次的 cursor。',
      parameters: {
        type: 'object',
        properties: {
          job: { type: 'string', description: '作业 ID（shell background 返回的 job-…）' },
          cursor: { type: 'integer', description: '字节游标，默认 0；续读填上次回执的 next' },
          wait_ms: { type: 'integer', description: '最多等多少毫秒（0–240000），默认 0 立即返回' },
          until_exit: { type: 'boolean', description: '等到作业结束才返回（最多 4 分钟）' },
        },
        required: ['job'],
      },
      permission: 'read',
      run: async (ctx, args) => {
        const id = String(args.job ?? '')
        const j = jobs.get(id)
        if (!j) return { content: `没有这个作业：${id}（job_list 看全部）`, exitCode: 2 }
        const cursor = typeof args.cursor === 'number' ? args.cursor : 0
        const waitMs = Math.min(240_000, Math.max(0, typeof args.wait_ms === 'number' ? args.wait_ms : 0))
        const untilExit = args.until_exit === true
        const deadline = Date.now() + (untilExit ? 240_000 : waitMs)
        let r = await jobs.read(j, cursor)
        if (untilExit) {
          // until_exit=true：真正等到作业结束（或超时 / 用户中断），再从 cursor 读出本段输出
          while (j.status === 'running' && Date.now() < deadline && !ctx?.signal?.aborted) {
            await new Promise((res) => setTimeout(res, 250))
          }
          r = await jobs.read(j, cursor)
        } else {
          while (!r.done && !r.text && Date.now() < deadline && !ctx?.signal?.aborted) {
            await new Promise((res) => setTimeout(res, 250))
            r = await jobs.read(j, cursor)
          }
        }
        const head = `[${j.id}] ${j.status}${j.exitCode != null ? ` exit=${j.exitCode}` : ''} bytes=${j.bytes} next=${r.next}`
        return { content: r.text ? `${head}\n${r.text}` : `${head}\n（暂无新输出）`, exitCode: 0 }
      },
    },
    {
      name: 'job_list',
      description: '列出当前会话的后台作业：ID、状态、退出码、命令与最近一行输出。只读不动。',
      parameters: { type: 'object', properties: {} },
      permission: 'read',
      run: async (ctx) => {
        // 按会话过滤：别的对话的作业不该出现在这里（用户在新对话里看不到它们，模型也不该提）
        const sid = ctx?.sessionId
        const list = jobs.list().filter((j) => !sid || j.sessionId === sid)
        if (!list.length) return { content: '（没有后台作业）', exitCode: 0 }
        const lines = list.map((j) => {
          const last = j.tail.trim().split('\n').pop() ?? ''
          return `${j.id} ${j.status}${j.exitCode != null ? ` exit=${j.exitCode}` : ''} ${j.description ?? ''}\n  cmd: ${j.command.slice(0, 120)}\n  last: ${last.slice(0, 160)}`
        })
        return { content: lines.join('\n'), exitCode: 0 }
      },
    },
    {
      name: 'job_kill',
      description: '终止一个还在跑的后台作业的整棵进程树，等它真的停下才返回。修改类操作：先向用户确认。',
      parameters: {
        type: 'object',
        properties: { job: { type: 'string', description: '作业 ID' } },
        required: ['job'],
      },
      permission: 'write',
      run: async (_ctx, args) => {
        const r = jobs.kill(String(args.job ?? ''))
        return { content: r.message, exitCode: r.ok ? 0 : 2 }
      },
    },
    {
      name: 'job_input',
      description: '向正在运行的后台作业写入标准输入（stdin），用于交互式命令确认（如 y/n、输入参数）或发送文本。',
      parameters: {
        type: 'object',
        properties: {
          job: { type: 'string', description: '作业 ID（job-…）' },
          input: { type: 'string', description: '要发送的输入文本' },
          newline: { type: 'boolean', description: '是否在末尾自动附加换行符，默认 true' },
          eof: { type: 'boolean', description: '写入后是否关闭 stdin（发送 EOF），默认 false' },
        },
        required: ['job', 'input'],
      },
      permission: 'write',
      tier: 'deferred',
      category: 'jobs',
      keywords: ['job', 'stdin', 'input', 'interactive', 'pty'],
      run: async (_ctx, args) => {
        const r = jobs.writeInput(String(args.job ?? ''), String(args.input ?? ''), {
          newline: args.newline !== false,
          eof: args.eof === true,
        })
        return { content: r.message, exitCode: r.ok ? 0 : 2 }
      },
    },
  ]
}