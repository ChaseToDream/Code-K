/**
 * 仓库发现路由 — /api/discover
 *
 * 扫描为异步且有预算（深度 / 条目数 / 时间 / 仓库数）；
 * 结果按 TTL 缓存，并发请求共享同一次扫描。
 */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { findReposAsync } from '../services/scanner.js'
import { createTaggedLogger } from '../lib/logger.js'

const logger = createTaggedLogger('Discover')

const CACHE_TTL_MS = 30_000

/** key -> { at: number, repos: Array<{ path: string, name: string }> } */
const discoveryCache = new Map()
/** key -> Promise<repos>，合并同时到达的扫描请求 */
const inFlight = new Map()

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * 默认扫描目录：优先用户可见目录，再兜底整个 home。
 * 逐个目录独立扫描（各自有预算），最后按路径去重。
 */
function defaultScanDirs() {
  const home = homedir()
  const profile = process.env.USERPROFILE || ''

  return [...new Set([
    join(home, 'Desktop'),
    join(home, 'Documents'),
    home,
    profile ? join(profile, 'Desktop') : '',
    profile ? join(profile, 'Documents') : '',
    process.env.HOME || '',
  ].filter(Boolean))]
}

async function scanAll(scanDirs) {
  const startedAt = Date.now()

  const results = await Promise.all(scanDirs.map(async (dir) => {
    try {
      return await findReposAsync(dir)
    } catch (err) {
      logger.warn('scan dir failed', { dir, error: err.message })
      return []
    }
  }))

  const seen = new Set()
  const repos = []
  for (const list of results) {
    for (const repo of list) {
      if (seen.has(repo.path)) continue
      seen.add(repo.path)
      repos.push(repo)
    }
  }

  logger.info('scan complete', {
    dirs: scanDirs.length,
    repos: repos.length,
    durationMs: Date.now() - startedAt,
  })

  return repos
}

/**
 * GET /api/discover?path=<custom>&refresh=1
 * 扫描常见目录（或指定目录）下的 Git 仓库
 */
export async function handleDiscover(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`)
  const customPath = url.searchParams.get('path')
  const forceRefresh = url.searchParams.get('refresh') === '1'

  let scanDirs
  if (customPath) {
    if (customPath.includes('\0')) {
      return sendJson(res, 400, { error: '无效路径' })
    }
    try {
      const info = await stat(customPath)
      if (!info.isDirectory()) {
        return sendJson(res, 400, { error: '路径不是目录' })
      }
    } catch {
      return sendJson(res, 400, { error: '路径不存在' })
    }
    scanDirs = [customPath]
  } else {
    scanDirs = defaultScanDirs()
  }

  const key = customPath || '__default__'
  const cached = discoveryCache.get(key)
  if (!forceRefresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return sendJson(res, 200, { repos: cached.repos, cached: true })
  }

  let task = inFlight.get(key)
  if (!task) {
    task = scanAll(scanDirs)
    inFlight.set(key, task)
    task.then(
      () => inFlight.delete(key),
      () => inFlight.delete(key),
    )
  }

  try {
    const repos = await task
    discoveryCache.set(key, { at: Date.now(), repos })
    return sendJson(res, 200, { repos, cached: false })
  } catch (err) {
    logger.error('scan failed', { key, error: err.message })
    return sendJson(res, 500, { error: '扫描失败' })
  }
}
