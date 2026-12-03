/**
 * 磁盘缓存管理 — 持久化解析结果避免重复解析
 *
 * 使用异步 IO + 原子写入（临时文件 + rename），避免大仓库缓存写阻塞事件循环或产生半写文件。
 */
import { existsSync, mkdirSync } from 'node:fs'
import { readFile, writeFile, rename, unlink, readdir, stat } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runGit } from '../git-utils.js'
import { createTaggedLogger } from '../lib/logger.js'

const logger = createTaggedLogger('Cache')

/**
 * 缓存数据结构版本。当 K 线数据语义发生不兼容变更（如影线 high/low 计算方式改变）时递增，
 * 旧版本缓存会被自动视为未命中，触发重新解析，避免展示陈旧数据。
 * 需与前端 src/lib/cache.ts 的 CACHE_SCHEMA_VERSION 保持一致。
 */
export const CACHE_SCHEMA_VERSION = 6

const __dirname = dirname(fileURLToPath(import.meta.url))
// Electron 打包后会通过 CODEK_CACHE_DIR 指向 userData；源码模式回退到 server/cache
const CACHE_DIR = process.env.CODEK_CACHE_DIR || join(__dirname, '..', 'cache')

// 确保缓存目录存在（仅启动时一次同步操作）
if (!existsSync(CACHE_DIR)) {
  mkdirSync(CACHE_DIR, { recursive: true })
}

/**
 * 获取缓存文件路径
 */
function getCachePath(repoId) {
  return join(CACHE_DIR, `${repoId}.json`)
}

/**
 * 获取仓库当前 HEAD
 * @param {string} repoPath
 * @returns {Promise<string|null>}
 */
export async function getHeadCommit(repoPath) {
  try {
    const output = await runGit(repoPath, ['rev-parse', 'HEAD'], { timeoutMs: 10_000, maxBuffer: 1024 * 1024 })
    return output.trim()
  } catch {
    return null
  }
}

/**
 * 读取缓存
 * @param {string} repoId
 * @returns {Promise<{repoName: string, repoPath: string, lastHead: string|null, maxCommits?: number, baselineLines?: Record<string, number>, stocks: any[], commitCount: number, timestamp: number, schemaVersion?: number}|null>} 缓存数据或 null
 */
export async function loadCache(repoId) {
  const cachePath = getCachePath(repoId)
  try {
    if (!existsSync(cachePath)) return null
    const raw = await readFile(cachePath, 'utf-8')
    const data = JSON.parse(raw)

    // 缓存过期检查（7天）
    if (Date.now() - data.timestamp > 7 * 24 * 60 * 60 * 1000) {
      await unlink(cachePath).catch(() => {})
      return null
    }

    // schemaVersion 不匹配时视为未命中，触发上层重新解析
    if (data.schemaVersion !== CACHE_SCHEMA_VERSION) {
      logger.warn('schemaVersion mismatch, invalidating', {
        repoId,
        cached: data.schemaVersion,
        expected: CACHE_SCHEMA_VERSION,
      })
      await unlink(cachePath).catch(() => {})
      return null
    }

    return data
  } catch {
    return null
  }
}

/**
 * 写入缓存（原子写：临时文件 + rename）
 * @param {string} repoId
 * @param {{repoName: string, repoPath: string, lastHead: string|null, maxCommits?: number, baselineLines?: Record<string, number>, stocks: any[], commitCount: number}} data
 */
export async function saveCache(repoId, data) {
  const cachePath = getCachePath(repoId)
  const tempPath = `${cachePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`

  try {
    const payload = JSON.stringify({
      ...data,
      schemaVersion: CACHE_SCHEMA_VERSION,
      timestamp: Date.now(),
    })
    await writeFile(tempPath, payload, { encoding: 'utf-8', mode: 0o600 })
    try {
      await rename(tempPath, cachePath)
    } catch {
      // Windows 等平台在目标已存在时 rename 可能失败，退化为先删后改名
      await unlink(cachePath).catch(() => {})
      await rename(tempPath, cachePath)
    }
    logger.info('saved', {
      repoId,
      commits: data.commitCount,
      stocks: data.stocks.length,
      bytes: payload.length,
    })
  } catch (err) {
    await unlink(tempPath).catch(() => {})
    logger.error('failed to save', { repoId, error: err.message })
  }
}

/**
 * 删除指定仓库缓存
 * @returns {Promise<boolean>}
 */
export async function deleteCache(repoId) {
  const cachePath = getCachePath(repoId)
  try {
    await unlink(cachePath)
    logger.info('deleted', { repoId })
    return true
  } catch {
    return false
  }
}

/**
 * 清理所有缓存
 * @returns {Promise<number>}
 */
export async function clearAllCache() {
  try {
    const files = await readdir(CACHE_DIR)
    let count = 0
    for (const file of files) {
      if (file.endsWith('.json')) {
        await unlink(join(CACHE_DIR, file))
        count++
      }
    }
    logger.info('cleared all', { count })
    return count
  } catch {
    return 0
  }
}

/**
 * 获取缓存统计（totalSize 为字节数）
 * @returns {Promise<{count: number, totalSize: number}>}
 */
export async function getCacheStats() {
  try {
    const files = (await readdir(CACHE_DIR)).filter(f => f.endsWith('.json'))
    let totalSize = 0
    for (const file of files) {
      totalSize += (await stat(join(CACHE_DIR, file))).size
    }
    return { count: files.length, totalSize }
  } catch {
    return { count: 0, totalSize: 0 }
  }
}
