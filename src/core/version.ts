/**
 * 软件版本号单一真相：直接从仓库根目录 package.json 读取。
 * 发版升级只需修改 package.json 的 "version"，CLI / Host / GUI / MCP / 安装包自动同步。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

function readAppVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkgPath = resolve(here, '../../package.json')
    const raw = readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {
    /* 兜底 */
  }
  return '0.1.0'
}

export const APP_VERSION = readAppVersion()
