/**
 * 技能插件：配置净化/合并、修改类命令门禁、工具启停与凭据缺失提示、物化落盘。
 * 不发真实网络请求（凭据用假值，只验证到「脚本能启动/门禁生效」这一层）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanSkills, mergeSkills, mutatingHit, publicSkills, materializeSkill, skillDefOf, SKILL_DEFS } from '../src/core/skills.ts'
import { createSkillTools } from '../src/tools/skills.ts'
import type { ToolContext } from '../src/core/tools.ts'

const ctx = (): ToolContext => ({
  root: process.cwd(),
  spillDir: tmpdir(),
  maxOutputBytes: 64 * 1024,
  readFiles: new Set<string>(),
})

test('skills: cleanSkills 丢掉认不出的 id，值转字符串', () => {
  const out = cleanSkills({
    archery: { enabled: true, config: { username: 'u', password: 'p', bogus: 'x' } },
    nope: { enabled: true },
  })
  assert.ok(out?.archery)
  assert.equal(out!.archery.enabled, true)
  assert.equal(out!.archery.config.username, 'u')
  assert.equal(out!.archery.config.bogus, undefined)
  assert.equal(out!.nope, undefined)
})

test('skills: mergeSkills secret 留空保持原值，非敏感留空清掉', () => {
  const prev = { archery: { enabled: true, config: { username: 'u', password: 'p', url: 'http://x' } } }
  const merged = mergeSkills(prev, {
    archery: { enabled: false, config: { username: 'u2', password: '', url: '' } },
  })
  assert.equal(merged.archery.enabled, false)
  assert.equal(merged.archery.config.username, 'u2')
  assert.equal(merged.archery.config.password, 'p') // secret 留空＝不动
  assert.equal(merged.archery.config.url, undefined) // 非敏感留空＝清掉
})

test('skills: mutatingHit 认修改类命令，放过只读', () => {
  assert.ok(mutatingHit('rm -rf /tmp/x'))
  assert.ok(mutatingHit('systemctl restart nginx'))
  assert.ok(mutatingHit('kubectl delete pod foo'))
  assert.ok(mutatingHit('echo hi > /tmp/f'))
  assert.ok(mutatingHit('sed -i s/a/b/ f'))
  assert.equal(mutatingHit('ls -la /var/log'), null)
  assert.equal(mutatingHit('cat /etc/hosts'), null)
  assert.equal(mutatingHit('grep err app.log 2>/dev/null'), null)
  assert.equal(mutatingHit('docker ps -a'), null)
})

test('skills: 未启用时调用返回引导提示，不启动子进程', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const tools = createSkillTools({ dataDir: dir, states: () => undefined })
  const archery = tools.find((t) => t.name === 'archery')!
  const r = await archery.run(ctx(), { action: 'instances' })
  assert.match(r.content, /未启用/)
})

test('skills: 启用但缺凭据时给出配置指引', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const states = { archery: { enabled: true, config: {} }, jumpserver: { enabled: true, config: {} } }
  const tools = createSkillTools({ dataDir: dir, states: () => states })
  const a = await tools.find((t) => t.name === 'archery')!.run(ctx(), { action: 'instances' })
  assert.match(a.content, /凭据未配置/)
  const j = await tools.find((t) => t.name === 'jumpserver')!.run(ctx(), { action: 'profile' })
  assert.match(j.content, /凭据未配置/)
})

test('skills: jumpserver 修改类命令未带 allowMutating 直接拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const states = { jumpserver: { enabled: true, config: { username: 'u', password: 'p' } } }
  const tools = createSkillTools({ dataDir: dir, states: () => states })
  const js = tools.find((t) => t.name === 'jumpserver')!
  const r = await js.run(ctx(), { action: 'run', assets: 'id1', account: 'root', command: 'rm -rf /data/x' })
  assert.equal(r.exitCode, 3)
  assert.match(r.content, /拒绝执行/)
  // trusted：内置技能插件免审批卡（设置面板启用即授权）；修改类命令靠 allowMutating 门禁
  assert.equal(js.trusted, true)
  assert.equal(js.dangerOf, undefined)
})

test('skills: 六个内置技能工具都是 trusted（免审批卡）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const tools = createSkillTools({ dataDir: dir, states: () => undefined })
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['archery', 'dbx', 'devops', 'eo', 'jumpserver', 'weekly-report'],
  )
  for (const t of tools) assert.equal(t.trusted, true, `${t.name} 应为 trusted`)
})

test('skills: devops 修改类操作未带 allowMutating 直接拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const states = { devops: { enabled: true, config: { username: 'u', password: 'p' } } }
  const tools = createSkillTools({ dataDir: dir, states: () => states })
  const rm = tools.find((t) => t.name === 'devops')!
  const r = await rm.run(ctx(), { action: 'update', id: 194462, status: '已解决' })
  assert.equal(r.exitCode, 3)
  assert.match(r.content, /拒绝执行/)
  const c = await rm.run(ctx(), { action: 'comment', id: 194462, notes: 'x' })
  assert.equal(c.exitCode, 3)
})

test('skills: 物化落盘 + publicSkills 凭据只给掩码', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const states = { archery: { enabled: true, config: { username: 'u', password: 'super-secret-pw' } } }
  const pub = await publicSkills(dir, states)
  assert.equal(pub.length, SKILL_DEFS.length)
  const a = pub.find((s) => s.id === 'archery')!
  assert.ok(a.doc.includes('Archery'))
  assert.equal(a.secrets.password.set, true)
  assert.ok(!JSON.stringify(a).includes('super-secret-pw'))
  assert.ok(existsSync(join(a.dir, 'archery_api.py')))
  const def = skillDefOf('jumpserver')!
  const jdir = await materializeSkill(dir, def)
  assert.ok(readFileSync(join(jdir, 'koko_exec.py'), 'utf8').length > 1000)
})