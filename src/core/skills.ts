/**
 * 技能插件：把「一份 SKILL.md + 几个助手脚本」作为一个可启停、可配置的插件内嵌进来。
 *
 * 资源随源码放在 src/skills/<id>/（打包时跟着 src 走），运行时物化到
 * <dataDir>/skills/<id>/ ——脚本作为独立 Node.js 进程运行（复用 PackLeader 自身的 Node 运行时，零外部依赖）。
 *
 * 配置存 config.json 的 skills 字段：{ <id>: { enabled, config: {字段: 值} } }。
 * 凭据只进「子进程环境变量 / 数据目录里的配置文件」，不进命令行参数、不回传前端明文。
 */

import { existsSync, readFileSync } from 'node:fs'
import { cp, mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseFrontmatter } from './project-rules.ts'
import { listNovelDirsSync } from './novel.ts'
import { registerSecret } from './redact.ts'

/** 设置面板上的一个可填字段 */
export interface SkillField {
  key: string
  label: string
  /** 字段控件类型（默认 text） */
  type?: 'text' | 'number' | 'toggle' | 'select'
  /** type=select 时的可选项 */
  options?: Array<{ value: string; label: string }>
  /** 密码类：界面用 password 输入框，回传只给掩码 */
  secret?: boolean
  placeholder?: string
  /** 留空时脚本用的默认值（仅提示，不代填） */
  defaultValue?: string
}

export interface SkillDef {
  id: string
  title: string
  /** 一句话说明（列表行显示） */
  summary: string
  /** 注册出来的工具名（启用即出现在工具清单里） */
  tool: string
  /** 随包资源目录里的文件（相对 src/skills/<id>/） */
  files: string[]
  /** 入口脚本（相对技能目录） */
  entry: string
  fields: SkillField[]
  /** 技能启用后注入 runtimeContext 的使用要点（声明式，消除 host.ts 硬编码分支） */
  contextHint?: (config: Record<string, string>, env?: { root?: string; dataDir?: string }) => string
}

export interface SkillState {
  enabled: boolean
  config: Record<string, string>
}

/** 给界面看的技能行：凭据只给掩码 + 是否已设置 */
export interface PublicSkill {
  id: string
  title: string
  summary: string
  tool: string
  enabled: boolean
  fields: SkillField[]
  /** 非敏感字段的当前值 */
  values: Record<string, string>
  /** 敏感字段：是否已设置 + 掩码（明文永不回传） */
  secrets: Record<string, { set: boolean; masked: string }>
  /** SKILL.md 全文（界面「查看说明」用） */
  doc: string
  /** 物化后的技能目录（说明里的 <skill-directory> 按它解析） */
  dir: string
  /** 知识库技能：已导入的 md 文档清单（其他技能没有） */
  kbDocs?: KbDoc[]
}

/** 知识库里的一份 md 文档（界面列表行） */
export interface KbDoc {
  name: string
  bytes: number
  /** 修改时间（毫秒时间戳） */
  mtime: number
}

const HERE = dirname(fileURLToPath(import.meta.url))
/** 随包资源根：src/core/skills.ts → src/skills */
const BUILTIN_ROOT = join(HERE, '..', 'skills')

export const SKILL_DEFS: SkillDef[] = [
  {
    id: 'archery',
    title: 'Archery 只读数据库查询',
    summary: '通过 Archery 平台查生产库：列实例/库/表、desc 表结构、只读 SELECT/SHOW/DESC/EXPLAIN，写操作一律拒绝。',
    tool: 'archery',
    files: ['SKILL.md', 'archery_api.mjs'],
    entry: 'archery_api.mjs',
    fields: [
      { key: 'url', label: 'Archery 地址', placeholder: 'http://10.1.10.129', defaultValue: 'http://10.1.10.129' },
      { key: 'username', label: '登录账号', placeholder: 'Archery 网页登录用户名' },
      { key: 'password', label: '登录密码', secret: true, placeholder: '只存本机数据目录，不回显' },
    ],
    contextHint: (cfg) =>
      `- archery：Archery 只读数据库查询已启用（地址 ${cfg.url || 'http://10.1.10.129'}）。` +
      '环境分工：线上/生产库用 archery，开发/测试库用 dbx——不要混用。不要用 shell 直连数据库；查陌生表先 desc 看注释再写 SQL；写操作走网页工单，不要尝试绕过。',
  },
  {
    id: 'jumpserver',
    title: 'JumpServer 堡垒机命令执行',
    summary: '在已授权服务器上跑命令：默认 koko 网页终端（作业中心被关也能用），备用 AccessKey 作业中心；修改/删除类命令需逐条确认。',
    tool: 'jumpserver',
    files: ['SKILL.md', 'koko_exec.mjs', 'js_api.mjs'],
    entry: 'koko_exec.mjs',
    fields: [
      { key: 'url', label: 'JumpServer 地址', placeholder: 'http://js.everhomes.com', defaultValue: 'http://js.everhomes.com' },
      { key: 'username', label: '网页登录账号', placeholder: 'koko 通道用（默认通道）' },
      { key: 'password', label: '网页登录密码', secret: true, placeholder: '只存本机数据目录，不回显' },
      { key: 'accessKey', label: 'AccessKey（可选）', placeholder: '作业中心备用通道用；不用可留空' },
      { key: 'secret', label: 'AccessKey Secret（可选）', secret: true, placeholder: '与 AccessKey 成对' },
    ],
    contextHint: (cfg) =>
      `- jumpserver：JumpServer 堡垒机已启用（地址 ${cfg.url || 'http://js.everhomes.com'}，默认 koko 通道）。` +
      '在服务器上跑命令用它，不要用 shell 直接 ssh；先 assets 找 id 再 run；修改/删除类命令逐条征得用户同意后带 allowMutating=true。',
  },
  {
    id: 'eo-deploy',
    title: 'EO 部署工具（Jenkins + GitLab）',
    summary: '能效后端服务打包/发版/分支合并：list/branches 只读探路，build/deploy/redeploy/merge 需逐条确认，prod 单独确认。',
    tool: 'eo',
    files: ['SKILL.md', 'eo.mjs'],
    entry: 'eo.mjs',
    fields: [
      { key: 'jenkinsUrl', label: 'Jenkins 地址', placeholder: 'http://10.1.10.141:8080/', defaultValue: 'http://10.1.10.141:8080/' },
      { key: 'jenkinsUser', label: 'Jenkins 账号', placeholder: 'Jenkins 登录用户名' },
      { key: 'jenkinsToken', label: 'Jenkins API Token', secret: true, placeholder: '只存本机数据目录，不回显' },
      { key: 'gitlabUrl', label: 'GitLab 地址（可选）', placeholder: '留空 = 脚本默认值' },
      { key: 'gitlabToken', label: 'GitLab Token（可选）', secret: true, placeholder: 'merge/branches 需要；不用可留空' },
    ],
    contextHint: (cfg) =>
      `- eo：EO 部署工具已启用（Jenkins ${cfg.jenkinsUrl || 'http://10.1.10.141:8080/'}）。` +
      '能效后端打包/发版/合并用它；先 list/branches 探路；build/deploy/redeploy/merge 逐条征得用户同意后带 allowMutating=true；prod 单独确认。',
  },
  {
    id: 'devops',
    title: 'DevOps（Redmine）问题管理',
    summary: '公司 DevOps 平台问题查询与流转：指派给我的/我报告的/搜索/详情/可选状态；改状态、指派、加备注需逐条确认。',
    tool: 'devops',
    files: ['SKILL.md', 'devops.mjs'],
    entry: 'devops.mjs',
    fields: [
      { key: 'url', label: 'DevOps 地址', placeholder: 'http://devops.lab.everhomes.com', defaultValue: 'http://devops.lab.everhomes.com' },
      { key: 'username', label: '登录账号', placeholder: 'DevOps 网页登录用户名' },
      { key: 'password', label: '登录密码', secret: true, placeholder: '只存本机数据目录，不回显' },
    ],
    contextHint: (cfg) =>
      `- devops：DevOps（Redmine）问题管理已启用（地址 ${cfg.url || 'http://devops.lab.everhomes.com'}）。` +
      '查/流转公司 DevOps 问题用它；mine 查指派给我的问题，改状态前先 statuses 看可选状态；update/comment 逐条征得用户同意后带 allowMutating=true。',
  },
  {
    id: 'server-ops',
    title: '服务器运维查看（开发/测试 SSH）',
    summary: '开发(10.1.10.125)/测试(10.1.10.147)服务器直连 SSH 看后端服务状态与日志；线上生产走 jumpserver 堡垒机，不直连。',
    tool: 'server-ops',
    files: ['SKILL.md', 'ssh_exec.mjs'],
    entry: 'ssh_exec.mjs',
    fields: [
      { key: 'devHost', label: '开发环境服务器', placeholder: '10.1.10.125', defaultValue: '10.1.10.125' },
      { key: 'testHost', label: '测试环境服务器', placeholder: '10.1.10.147', defaultValue: '10.1.10.147' },
      { key: 'username', label: 'SSH 账号', placeholder: 'everhomes', defaultValue: 'everhomes' },
      { key: 'password', label: 'SSH 密码', secret: true, placeholder: '只存本机数据目录，不回显' },
      { key: 'node', label: 'Node 路径（可选）', placeholder: '留空 = 复用内置 Node' },
    ],
    contextHint: (cfg) =>
      `- server-ops：开发/测试服务器 SSH 查看已启用（开发 ${cfg.devHost || '10.1.10.125'} / 测试 ${cfg.testHost || '10.1.10.147'}，账号 ${cfg.username || 'everhomes'}）。` +
      '看后端服务状态/日志：开发/测试用 server-ops（env=dev/test），线上生产用 jumpserver 堡垒机——不要直连生产。修改类命令先征得用户同意再带 allowMutating=true。',
  },
  {
    id: 'dbx-mcp',
    title: 'DBX MCP 数据库连接',
    summary: '通过 @dbx-app/mcp-server 访问 DBX 配置的内部开发/测试数据库：列连接/库/表、查结构、执行查询、添加连接。',
    tool: 'dbx',
    files: ['SKILL.md', 'dbx_mcp_bridge.cjs'],
    entry: 'dbx_mcp_bridge.cjs',
    fields: [
      { key: 'command', label: 'MCP 启动命令（可选）', placeholder: '留空 = dbx-mcp-server（npm 全局安装后可用）', defaultValue: 'dbx-mcp-server' },
      { key: 'dataDir', label: 'DBX 数据目录（可选）', placeholder: '留空 = %APPDATA%\\com.dbx.app' },
      { key: 'webUrl', label: 'DBX Web 地址（可选）', placeholder: '填了走 Web 模式，如 http://127.0.0.1:4567' },
      { key: 'webPassword', label: 'DBX Web 密码（可选）', secret: true, placeholder: 'Web 模式用；本地模式留空' },
      { key: 'scope', label: '连接作用域（可选）', placeholder: '留空 = all；可填连接名/ID 逗号分隔，只暴露这些' },
      { key: 'node', label: 'Node 路径（可选）', placeholder: '留空 = 复用内置 Node' },
    ],
    contextHint: () =>
      '- dbx：DBX MCP 数据库连接已启用。环境分工：开发/测试库用 dbx，线上/生产库用 archery——不要混用。先 connections 确认连接名（eo-mysql-dev/eo-mysql-test 等），查陌生表先 describe；默认只读，写操作先征得用户同意再带 allowMutating=true；生产连接默认不碰。',
  },
  {
    id: 'knowledge',
    title: '知识库（Markdown 导入）',
    summary: '导入本地 .md 文档作为长期知识库：模型可列目录、搜索、读全文；在设置面板随时导入/移除。',
    tool: 'knowledge',
    files: ['SKILL.md'],
    entry: '',
    fields: [],
    contextHint: () =>
      '- knowledge：本地知识库已启用。用户在 设置 → 插件与 MCP → 知识库 导入的 Markdown 文档可用 knowledge 工具查阅：' +
      'action=list 列文档；search 按关键词定位（返回命中行）；read 读全文（大文档用 offset/limit 分段）。' +
      '回答涉及公司项目/业务约定/运维手册等领域知识时先查知识库，不要凭空编造；import/remove 由用户在设置面板操作，模型不要主动增删文档。',
  },
  {
    id: 'novel',
    title: '长篇写作',
    summary: '长篇小说与中英双语精读工程化写作：设定/人物/大纲/章节/伏笔台账，按章组装上下文包，内置双语逐句精读规范与校验脚本，提交时自动维护记忆与一致性检查。',
    tool: 'novel',
    files: ['SKILL.md', 'bilingual-guide.md', 'split_source.mjs', 'verify_bilingual.mjs'],
    entry: '',
    fields: [
      { key: 'dir', label: '工程子目录', type: 'text', placeholder: 'novel', defaultValue: 'novel' },
      { key: 'genreStyle', label: '默认流派风格', type: 'text', placeholder: 'general / lowkey / reversal / farming / epic / daily', defaultValue: 'general' },
      { key: 'chapterWords', label: '每章目标字数', type: 'number', placeholder: '3000', defaultValue: '3000' },
      { key: 'packBudget', label: '上下文包预算（token）', type: 'number', placeholder: '24000', defaultValue: '24000' },
      { key: 'autoReview', label: '提交前自动派子代理审校', type: 'toggle', defaultValue: 'on' },
      { key: 'reviewerModel', label: '审校模型（可选）', type: 'text', placeholder: '留空沿用当前会话模型，如 deepseek-reasoner' },
      { key: 'plannerModel', label: '规划模型（可选）', type: 'text', placeholder: '留空沿用当前会话模型' },
      { key: 'confirmOutline', label: '大纲变更前先征求作者确认', type: 'toggle', defaultValue: 'on' },
    ],
    contextHint: (cfg, env) => {
      const subDir = cfg.dir?.trim() || 'novel'
      const targetWords = cfg.chapterWords?.trim() || '3000'
      let progress = ''
      if (env?.root) {
        try {
          const allProjects = listNovelDirsSync(env.root, subDir)
          if (allProjects.length > 1) {
            const listStr = allProjects.map((p) => `《${p.title}》(dir="${p.relDir}")`).join('、')
            progress = ` 当前工作目录共有 ${allProjects.length} 部小说工程：${listStr}；操作指定作品时务必传 book="书名" 或 dir="相对目录"。`
          } else if (allProjects.length === 1) {
            const only = allProjects[0]!
            const metaPath = join(only.novelDir, 'novel.json')
            const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
              title?: string
              currentVolume?: string
              currentChapter?: number
            }
            const threadsPath = join(only.novelDir, 'memory', 'threads.json')
            let openThreads = 0
            if (existsSync(threadsPath)) {
              const list = JSON.parse(readFileSync(threadsPath, 'utf8')) as Array<{ status?: string }>
              if (Array.isArray(list)) openThreads = list.filter((t) => t?.status !== 'closed').length
            }
            progress = ` 当前工程：《${meta.title || only.title}》(dir="${only.relDir}") ${meta.currentVolume || 'v01'} 第 ${meta.currentChapter ?? 0} 章，未收伏笔 ${openThreads} 个。`
          }
        } catch {
          /* 读取失败不阻塞主链路 */
        }
      }
      const reviewerHint = cfg.reviewerModel?.trim()
        ? `（派 subagent 时指定 model="${cfg.reviewerModel.trim()}"）`
        : ''
      const plannerHint = cfg.plannerModel?.trim()
        ? `规划总纲/卷纲/章纲时可派 subagent(model="${cfg.plannerModel.trim()}")；`
        : ''
      const skillDir = env?.dataDir ? join(env.dataDir, 'skills', 'novel') : join(BUILTIN_ROOT, 'novel')
      return (
        `- novel / novel_write：长篇写作已启用（工程目录 ${subDir}/，每章约 ${targetWords} 字）。${progress}` +
        '写章前必须先调 novel(action=status) + novel(action=context_pack) 组装上下文，不要凭记忆写设定；' +
        plannerHint +
        '写完调 novel_write(action=chapter_write) 再 novel_write(action=chapter_commit) 落盘摘要与人物状态/伏笔变化（支持 realm 与 publicRealm 双轨）；' +
        (cfg.autoReview === 'off'
          ? ''
          : `提交前按 novel(action=review_guide) 派 subagent 审校${reviewerHint}，并用 novel_write(action=quality_record) 落盘评分；`) +
        '排查角色修为/出场用 novel(action=character_track)，跨章改名用 novel_write(action=batch_replace)；' +
        '总纲/卷纲/硬设定(rules.md)修改先征得作者同意。' +
        `内置「中英双语逐句精读（bilingual-novel）」：当用户说中英双语/双语精读/逐句翻译/逐句对照/词汇精解/单词词组详解时，先 read "${join(skillDir, 'bilingual-guide.md')}" 并使用 "${join(skillDir, 'split_source.mjs')}" 与 "${join(skillDir, 'verify_bilingual.mjs')}" 按规范执行。`
      )
    },
  },
  {
    id: 'txt-reader',
    title: 'TXT 阅读器',
    summary: '独立的多文档 TXT 阅读与语音朗读插件（支持 Win11 本地自然语音、后台桌面悬浮朗读、书签与全文搜索）。',
    tool: 'txt-reader',
    files: ['SKILL.md'],
    entry: '',
    fields: [],
  },
  {
    id: 'daily-report',
    title: '每日工作日报',
    summary: '每天自动汇总当天所有历史对话记录，总结为结构化工作日报列表（支持顶栏一键生成、勾选筛选、复制与归档）。',
    tool: 'daily_report',
    files: [],
    entry: '',
    fields: [
      { key: 'defaultTag', label: '默认项目标签（可选）', placeholder: '无法识别项目名时使用，如：数智能效' },
      {
        key: 'tagRules',
        label: '目录/关键词标签映射（可选）',
        placeholder: 'datawarehouse=数智能效,shuguang=曙光医院',
      },
      {
        key: 'extraPrompt',
        label: '补充汇总要求（可选）',
        placeholder: '如：重点突出修复的问题和结论，每条不超过40字',
      },
    ],
    contextHint: (cfg) =>
      '- daily_report：每日工作日报插件已启用。当用户要求写日报/总结今日工作时，先调用 daily_report(action="collect", date="YYYY-MM-DD") 获取当天全部历史对话摘要，' +
      '再严格按「MM-DD\\n1、【项目名】具体完成的工作内容；\\n2、【项目名】...」的简洁列表格式输出（合并同类调试，过滤闲聊），' +
      (cfg.defaultTag ? `未明确项目名时默认用【${cfg.defaultTag}】，` : '') +
      '生成后可调用 daily_report(action="save") 归档保存。',
  },
  {
    id: 'data-repair',
    title: '数据补数预览（R01 掉零修复）',
    summary: '基于 Archery 只读巡检掉零读数块、可视化展示修复前后对比与电量影响，并生成带指纹的 Archery 审批工单与回滚 SQL。',
    tool: 'data-repair',
    files: [
      'SKILL.md',
      'repair_api.mjs',
      'detect_zero_drop.sql',
      'preview_zero_drop.sql',
      'apply_zero_drop.sql',
      'rollback_zero_drop.sql',
      'ddl_data_repair.sql',
    ],
    entry: 'repair_api.mjs',
    fields: [
      { key: 'instance', label: '默认 Archery 实例', placeholder: '数智能效saas现网-doris', defaultValue: '数智能效saas现网-doris' },
      { key: 'defaultDb', label: '默认租户库', placeholder: 'chujiang_dm', defaultValue: 'chujiang_dm' },
      { key: 'threshold', label: '默认单步阈值 (%)', type: 'number', placeholder: '5.0', defaultValue: '5.0' },
    ],
    contextHint: (cfg) =>
      `- data-repair：数据补数预览插件已启用（默认实例 ${cfg.instance || '数智能效saas现网-doris'}，默认库 ${cfg.defaultDb || 'chujiang_dm'}）。` +
      '用户可在顶栏「数据补数」打开可视化前后对比工作台；只读查询复用 archery 插件，写操作只生成带 sha256 指纹的 SQL 交 Archery 网页工单人工审批。',
  },
  {
    id: 'clash-proxy',
    title: '网络代理（Clash / Mihomo）',
    summary: '内置 Clash/Mihomo 代理插件：订阅管理、节点测速与切换、规则覆写、实时连接监控；支持仅代理 PackLeader 与 CLI（内网自动直连）或开启 Windows 系统代理。',
    tool: 'proxy',
    files: [],
    entry: '',
    fields: [],
    contextHint: () =>
      '- proxy：内置网络代理插件已启用。查询代理状态/策略组/节点测速/活跃连接直接调用 proxy(action=status|groups|test_delay|connections)；' +
      '切换节点(select)、切换模式(set_mode)或添加分流规则(add_rule)须先征得用户同意后带 allowMutating=true。',
  },
  {
    id: 'pc-cleanup',
    title: 'Windows 一键清理与优化',
    summary: '清理本机浏览记录/垃圾文件/开发缓存/释放内存，并提供可一键还原的系统响应与电源配置优化（支持预览与 UAC 提权）。',
    tool: 'pc_cleanup',
    files: ['SKILL.md', 'clean.ps1'],
    entry: 'clean.ps1',
    fields: [
      { key: 'workDir', label: '日志与备份目录（可选）', placeholder: '留空 = %LOCALAPPDATA%\\pc-cleanup' },
      { key: 'skipNewerThanMin', label: '跳过最近 N 分钟临时文件', type: 'number', placeholder: '10', defaultValue: '10' },
    ],
    contextHint: (cfg) =>
      `- pc_cleanup：Windows 一键清理与优化已启用（日志/备份目录 ${cfg.workDir || '%LOCALAPPDATA%\\pc-cleanup'}）。` +
      '清理浏览记录/垃圾文件/开发缓存/释放内存/系统优化用它；先用 action=preview 预览可释放空间和计划，征得用户同意后再带 allowMutating=true 调 action=clean 或 action=restore；' +
      '需要管理员清理高级项/待机内存/系统级优化时可带 elevate=true 弹 UAC 提权；激进优化(aggressive)与重启资源管理器(restartExplorer)必须先说明副作用并获明确同意。',
  },
]

export const skillDefOf = (id: string): SkillDef | undefined => SKILL_DEFS.find((d) => d.id === id)

/** 将所有已启用技能的使用要点拼成 runtimeContext 段落（供 host 注入） */
export function formatSkillsContext(
  states: Record<string, SkillState> | undefined,
  env?: { root?: string; dataDir?: string },
): string {
  const lines: string[] = []
  for (const def of SKILL_DEFS) {
    const st = states?.[def.id]
    if (!st?.enabled) continue
    const hint = def.contextHint?.(st.config, env)
    if (hint) lines.push(hint)
  }
  return lines.length ? `已启用的技能插件：\n${lines.join('\n')}` : ''
}

/** 净化 config.json / host 命令传来的 skills 字段：认不出的 id 丢掉，值一律转字符串 */
export function cleanSkills(raw: unknown): Record<string, SkillState> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, SkillState> = {}
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const def = skillDefOf(id)
    if (!def || !v || typeof v !== 'object') continue
    const row = v as Record<string, unknown>
    const config: Record<string, string> = {}
    if (row.config && typeof row.config === 'object') {
      for (const f of def.fields) {
        const val = (row.config as Record<string, unknown>)[f.key]
        if (typeof val === 'string' && val.trim()) config[f.key] = val.trim()
      }
    }
    out[id] = { enabled: row.enabled === true, config }
  }
  return Object.keys(out).length ? out : undefined
}

/** 合并保存：整份替换语义（界面每次发全量）；secret 字段传空串＝保持原值 */
export function mergeSkills(
  prev: Record<string, SkillState> | undefined,
  incoming: Record<string, { enabled?: boolean; config?: Record<string, unknown> }>,
): Record<string, SkillState> {
  const out: Record<string, SkillState> = {}
  for (const def of SKILL_DEFS) {
    const row = incoming[def.id]
    if (!row) continue
    const old = prev?.[def.id]
    const config: Record<string, string> = { ...(old?.config ?? {}) }
    for (const f of def.fields) {
      const v = row.config?.[f.key]
      if (typeof v !== 'string') continue
      const t = v.trim()
      if (t) config[f.key] = t
      else if (!f.secret) delete config[f.key] // 非敏感字段清空＝真清掉；secret 留空＝不动
    }
    out[def.id] = { enabled: row.enabled === true, config }
  }
  return out
}

/** 把随包资源物化到数据目录（内容一致就跳过写盘），返回技能目录 */
export async function materializeSkill(dataDir: string, def: SkillDef): Promise<string> {
  // 无脚本且无附属随包文件的技能（如 knowledge / daily-report / clash-proxy）：不物化，直接给文档目录
  if (!def.entry && def.files.length <= 1) {
    return def.id === 'knowledge' ? knowledgeDir(dataDir) : join(dataDir, 'skills', def.id)
  }
  const dir = join(dataDir, 'skills', def.id)
  await mkdir(dir, { recursive: true })
  for (const name of def.files) {
    const src = join(BUILTIN_ROOT, def.id, name)
    const dst = join(dir, name)
    const data = await readFile(src)
    let same = false
    try {
      same = readFileSync(dst).equals(data)
    } catch {
      /* 目标不存在 */
    }
    if (!same) await writeFile(dst, data)
  }
  // vendor 依赖目录（如 server-ops 的 ssh2）：整目录同步到物化目录，脚本才能 require 到
  const vendorSrc = join(BUILTIN_ROOT, def.id, 'node_modules')
  if (existsSync(vendorSrc)) {
    await cp(vendorSrc, join(dir, 'node_modules'), { recursive: true })
  }
  return dir
}

/** 启动时物化已启用技能的随包脚本/指南，确保新电脑无需打开设置页即可直接使用 */
export async function materializeEnabledSkills(
  dataDir: string,
  states: Record<string, SkillState> | undefined,
): Promise<void> {
  for (const def of SKILL_DEFS) {
    if (!states?.[def.id]?.enabled) continue
    try {
      await materializeSkill(dataDir, def)
    } catch {
      /* 单个技能物化失败不阻塞启动 */
    }
  }
}

// ---------------- 知识库（knowledge）：md 文档导入/清单/移除 ----------------

/** 知识库文档目录：dataDir/knowledge（与技能脚本目录分开，物化/清理技能不会碰它） */
export const knowledgeDir = (dataDir: string): string => join(dataDir, 'knowledge')

/** 只认 .md/.markdown/.txt 的纯文本文档；文件名去掉路径分隔符防目录穿越 */
export function sanitizeKbName(raw: string): string | null {
  const name = basename(raw.trim()).replace(/[\\/:*?"<>|]/g, '_')
  if (!name || name === '.' || name === '..') return null
  if (!/\.(md|markdown|txt)$/i.test(name)) return null
  return name
}

/** 单份文档大小上限（1MB）：知识库是给模型读的，不是网盘 */
export const KB_MAX_BYTES = 1024 * 1024

/** 导入一批本地文件到知识库；同名覆盖。返回逐文件结果（成功的名字 / 失败原因） */
export async function importKbFiles(
  dataDir: string,
  paths: string[],
): Promise<{ imported: string[]; skipped: { path: string; reason: string }[] }> {
  const dir = knowledgeDir(dataDir)
  await mkdir(dir, { recursive: true })
  const imported: string[] = []
  const skipped: { path: string; reason: string }[] = []
  for (const p of paths) {
    const name = sanitizeKbName(p)
    if (!name) {
      skipped.push({ path: p, reason: '只支持 .md/.markdown/.txt 文件' })
      continue
    }
    try {
      const st = await stat(p)
      if (!st.isFile()) {
        skipped.push({ path: p, reason: '不是文件' })
        continue
      }
      if (st.size > KB_MAX_BYTES) {
        skipped.push({ path: p, reason: `超过单文件上限 ${Math.round(KB_MAX_BYTES / 1024)}KB` })
        continue
      }
      const data = await readFile(p)
      await writeFile(join(dir, name), data)
      imported.push(name)
    } catch (e) {
      skipped.push({ path: p, reason: (e as Error).message })
    }
  }
  return { imported, skipped }
}

/** 知识库文档清单（按名字排序；目录不存在＝空） */
export async function listKbDocs(dataDir: string): Promise<KbDoc[]> {
  const dir = knowledgeDir(dataDir)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const out: KbDoc[] = []
  for (const name of names) {
    if (!sanitizeKbName(name)) continue
    try {
      const st = await stat(join(dir, name))
      if (st.isFile()) out.push({ name, bytes: st.size, mtime: st.mtimeMs })
    } catch {
      /* 刚被删掉 */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** 移除一份文档；名字非法或不存在返回 false */
export async function removeKbDoc(dataDir: string, name: string): Promise<boolean> {
  const clean = sanitizeKbName(name)
  if (!clean || clean !== name.trim()) return false
  try {
    await unlink(join(knowledgeDir(dataDir), clean))
    return true
  } catch {
    return false
  }
}

/** SKILL.md 全文（读随包资源；物化前也能看） */
export function skillDoc(def: SkillDef): string {
  try {
    return readFileSync(join(BUILTIN_ROOT, def.id, 'SKILL.md'), 'utf8')
  } catch {
    return ''
  }
}

const mask = (s: string): string => (s.length <= 8 ? '****' : `${s.slice(0, 3)}…${s.slice(-3)}`)

/** 给界面的技能清单（含物化目录；凭据只给掩码） */
export async function publicSkills(
  dataDir: string,
  states: Record<string, SkillState> | undefined,
): Promise<PublicSkill[]> {
  const out: PublicSkill[] = []
  for (const def of SKILL_DEFS) {
    const st = states?.[def.id]
    const dir = await materializeSkill(dataDir, def)
    const values: Record<string, string> = {}
    const secrets: PublicSkill['secrets'] = {}
    for (const f of def.fields) {
      const v = st?.config[f.key] ?? ''
      if (f.secret) secrets[f.key] = { set: Boolean(v), masked: v ? mask(v) : '' }
      else values[f.key] = v
    }
    out.push({
      id: def.id,
      title: def.title,
      summary: def.summary,
      tool: def.tool,
      enabled: st?.enabled === true,
      fields: def.fields,
      values,
      secrets,
      doc: skillDoc(def),
      dir,
      ...(def.id === 'knowledge' ? { kbDocs: await listKbDocs(dataDir) } : {}),
    })
  }
  return out
}

/** 把配置里的凭据登记进脱敏器（日志/审计落盘时按字面遮掉） */
export function registerSkillSecrets(states: Record<string, SkillState> | undefined): void {
  for (const def of SKILL_DEFS) {
    const cfg = states?.[def.id]?.config
    if (!cfg) continue
    for (const f of def.fields) if (f.secret) registerSecret(cfg[f.key])
  }
}

/**
 * 一次技能调用的运行环境：入口脚本绝对路径 + 子进程环境变量 + 需要清理的临时凭据文件。
 * 凭据经环境变量 / 数据目录内的配置文件传给脚本，绝不出现在命令行参数里。
 */
export interface SkillRuntime {
  script: string
  dir: string
  env: Record<string, string>
  /** 跑完要删的临时文件（含凭据的） */
  cleanup: string[]
}

export async function skillRuntime(dataDir: string, def: SkillDef, st: SkillState): Promise<SkillRuntime> {
  const dir = await materializeSkill(dataDir, def)
  const cfg = st.config
  const env: Record<string, string> = {}
  const cleanup: string[] = []
  const credDir = join(dataDir, 'skills', '.cred')

  if (def.id === 'archery') {
    await mkdir(credDir, { recursive: true })
    const file = join(credDir, 'archery.json')
    await writeFile(
      file,
      JSON.stringify({ url: cfg.url || 'http://10.1.10.129', username: cfg.username ?? '', password: cfg.password ?? '' }),
      'utf8',
    )
    env.ARCHERY_CONFIG = file
    // 配置文件常驻（脚本每次调用都读它），不算临时文件；权限靠数据目录本身
  } else if (def.id === 'dbx-mcp') {
    if (cfg.command) env.DBX_MCP_COMMAND = cfg.command
    if (cfg.dataDir) env.DBX_DATA_DIR = cfg.dataDir
    if (cfg.webUrl) env.DBX_WEB_URL = cfg.webUrl
    if (cfg.webPassword) env.DBX_WEB_PASSWORD = cfg.webPassword
    if (cfg.scope) env.DBX_SCOPE = cfg.scope
  } else if (def.id === 'eo-deploy') {
    env.JENKINS_URL = cfg.jenkinsUrl || 'http://10.1.10.141:8080/'
    if (cfg.jenkinsUser) env.JENKINS_USER = cfg.jenkinsUser
    if (cfg.jenkinsToken) env.JENKINS_TOKEN = cfg.jenkinsToken
    if (cfg.gitlabUrl) env.GITLAB_URL = cfg.gitlabUrl
    if (cfg.gitlabToken) env.GITLAB_TOKEN = cfg.gitlabToken
  } else if (def.id === 'devops') {
    env.RM_URL = cfg.url || 'http://devops.lab.everhomes.com'
    if (cfg.username) env.RM_USERNAME = cfg.username
    if (cfg.password) env.RM_PASSWORD = cfg.password
  } else if (def.id === 'server-ops') {
    if (cfg.password) env.SERVER_SSH_PASSWORD = cfg.password
  } else if (def.id === 'jumpserver') {
    if (cfg.url) env.JS_URL = cfg.url
    if (cfg.username) env.JS_USERNAME = cfg.username
    if (cfg.password) env.JS_PASSWORD = cfg.password
    if (cfg.accessKey && cfg.secret) {
      await mkdir(credDir, { recursive: true })
      const file = join(credDir, 'jumpserver-key.json')
      await writeFile(file, JSON.stringify({ host: cfg.url || '', accessKey: cfg.accessKey, secret: cfg.secret }), 'utf8')
      env.JS_KEY_FILE = file
      // js_api.mjs 读 JS_KEY_ID/JS_KEY_SECRET 或 JS_KEY_FILE，两套都给
      env.JS_KEY_ID = cfg.accessKey
      env.JS_KEY_SECRET = cfg.secret
    }
  }
  return { script: join(dir, def.entry), dir, env, cleanup }
}

/** 探测 Node 可执行文件：配置指定 > 当前宿主进程自身的 Node（process.execPath） */
export function resolveNode(configured?: string): string {
  if (configured && existsSync(configured)) return configured
  return process.execPath
}

/**
 * jumpserver 的修改/删除类命令门禁（与内嵌脚本的 MUTATING_PATTERNS 同源精简版）。
 * 工具层用它决定「这次调用要不要用户确认」：命中且未带 allowMutating 时，
 * 把命令标成危险操作交给审批卡（full 档也会问）；用户批准后模型再带 allowMutating 重发。
 */
const MUTATING_RE = new RegExp(
  [
    String.raw`\brm\b`, String.raw`\brmdir\b`, String.raw`\bmv\b`, String.raw`\bcp\b`, String.raw`\bdd\b`,
    String.raw`\bmkfs\w*\b`, String.raw`\btruncate\b`, String.raw`\bshred\b`, String.raw`\btee\b`,
    String.raw`\bshutdown\b`, String.raw`\breboot\b`, String.raw`\bpoweroff\b`, String.raw`\bhalt\b`,
    String.raw`\bsystemctl\s+(start|stop|restart|reload|enable|disable|mask)\b`,
    String.raw`\bservice\s+\S+\s+(start|stop|restart|reload)\b`,
    String.raw`\bkill\b`, String.raw`\bkillall\b`, String.raw`\bpkill\b`,
    String.raw`\bchmod\b`, String.raw`\bchown\b`, String.raw`\bchgrp\b`, String.raw`\bsetfacl\b`,
    String.raw`\bsed\s+([^|]*\s)?-i\b`,
    String.raw`\byum\s+(install|remove|erase|update|upgrade)\b`,
    String.raw`\bapt(-get)?\s+(install|remove|purge|update|upgrade)\b`,
    String.raw`\bpip3?\s+(install|uninstall)\b`,
    String.raw`\biptables\b`, String.raw`\bfirewall-cmd\b`, String.raw`\bufw\s+\S+`,
    String.raw`\buser(add|del|mod)\b`, String.raw`\bgroup(add|del|mod)\b`, String.raw`\bpasswd\b`,
    String.raw`\bcrontab\s+-[re]\b`,
    String.raw`\bkubectl\s+(delete|scale|apply|edit|patch|replace|create|rollout\s+(restart|undo|pause))\b`,
    String.raw`\bhelm\s+(uninstall|install|upgrade|rollback)\b`,
    String.raw`\bdocker\s+(rm|rmi|stop|kill|restart|create|run|build|push|volume\s+rm|system\s+prune)\b`,
    String.raw`\bdocker-compose\s+(down|rm|stop|up|build)\b`,
    String.raw`\bscp\b`, String.raw`\brsync\b`,
    String.raw`\b(DROP|TRUNCATE|ALTER)\s+(TABLE|DATABASE|INDEX)\b`,
    String.raw`\bDELETE\s+FROM\b`, String.raw`\bUPDATE\s+\S+\s+SET\b`, String.raw`\bINSERT\s+INTO\b`,
  ].join('|'),
  'i',
)

// 重定向写文件（排除 2>/dev/null、>/dev/null、>/dev/tcp/...、2>&1，以及 -> / => 箭头）
const REDIRECT_RE = new RegExp(
  String.raw`(?<![0-9&=-])>>?\s*(?!/dev/(?:null|stdout|stderr|tcp/|udp/)|&)\S`,
  'i',
)

/** 剥离单/双引号内的字面量文本，仅用于重定向检测（避免误伤 -printf '%p -> %l'、echo "$u => "） */
function stripQuotedLiterals(command: string): string {
  return command.replace(/'[^']*'|"([^"\\]|\\.)*"/g, '""')
}

/** 命中修改/删除模式时返回命中的片段，否则 null */
export function mutatingHit(command: string): string | null {
  const m = MUTATING_RE.exec(command)
  if (m) return m[0]
  const r = REDIRECT_RE.exec(stripQuotedLiterals(command))
  return r ? r[0] : null
}

// ---------- 开放式用户自定义 Skills 自动发现（渐进式披露，零改源码扩展） ----------

export interface UserSkillMeta {
  name: string
  description: string
  triggers?: string[]
  skillFile: string
  dir: string
  scope: 'project' | 'global'
}

/**
 * 扫描开放式用户自定义技能目录：
 *   - 全局：`<dataDir>/user-skills/<name>/SKILL.md`
 *   - 项目：`<root>/.packleader/skills/<name>/SKILL.md`（同名时项目级覆盖全局）
 * 仅解析 YAML Frontmatter 元数据，不把完整正文塞入上下文。
 */
export async function discoverUserSkills(opts: { root?: string; dataDir?: string }): Promise<UserSkillMeta[]> {
  const map = new Map<string, UserSkillMeta>()
  const scanDir = async (base: string, scope: 'project' | 'global') => {
    let dirs: string[] = []
    try {
      dirs = (await readdir(base)).sort()
    } catch {
      return
    }
    for (const d of dirs) {
      const skillDir = join(base, d)
      const skillFile = join(skillDir, 'SKILL.md')
      if (!existsSync(skillFile)) continue
      try {
        const raw = await readFile(skillFile, 'utf8')
        const { meta, body } = parseFrontmatter(raw)
        if (!body) continue
        const name = (typeof meta.name === 'string' && meta.name.trim()) || d
        const firstLine = body.split(/\r?\n/).find((l) => l.trim())?.replace(/^#+\s*/, '').slice(0, 120) ?? ''
        const description = (typeof meta.description === 'string' && meta.description.trim()) || firstLine || `自定义技能 ${name}`
        const triggers = Array.isArray(meta.triggers)
          ? meta.triggers
          : typeof meta.triggers === 'string' && meta.triggers
            ? meta.triggers.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined
        map.set(name.toLowerCase(), {
          name,
          description,
          ...(triggers?.length ? { triggers } : {}),
          skillFile: resolve(skillFile),
          dir: resolve(skillDir),
          scope,
        })
      } catch {
        /* 跳过损坏的 SKILL.md */
      }
    }
  }
  if (opts.dataDir) await scanDir(join(resolve(opts.dataDir), 'user-skills'), 'global')
  if (opts.root) await scanDir(join(resolve(opts.root), '.packleader', 'skills'), 'project')
  return [...map.values()]
}

/** 将发现的用户自定义技能格式化为极简渐进式披露索引（注入 runtimeContext） */
export async function formatUserSkillsContext(opts: { root?: string; dataDir?: string }): Promise<string> {
  const list = await discoverUserSkills(opts)
  if (!list.length) return ''
  const lines = list.map((s) => {
    const trig = s.triggers?.length ? `（触发：${s.triggers.join(' / ')}）` : ''
    return `- ${s.name} [${s.scope}]：${s.description}${trig} → 使用前先 read "${s.skillFile}"`
  })
  return `用户自定义技能（按需读取 SKILL.md 后执行）：\n${lines.join('\n')}`
}