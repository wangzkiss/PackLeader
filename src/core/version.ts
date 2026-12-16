/**
 * 软件版本号单一真相：优先读取仓库根目录 version.json，缺失时回落到 package.json。
 * 发版升级只需修改根目录 version.json 的 "version"，CLI / Host / GUI / MCP / 安装包自动同步。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

function readVersionFrom(path: string): string {
  try {
    const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {
    /* 跳过不存在或损坏的文件 */
  }
  return ''
}

function readAppVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return (
    readVersionFrom(resolve(here, '../../version.json')) ||
    readVersionFrom(resolve(here, '../../package.json')) ||
    '0.0.0'
  )
}

export const APP_VERSION = readAppVersion()
