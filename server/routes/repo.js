/**
 * 仓库路由 — /api/log
 */
import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { getCommitsWithDiff } from '../services/parser.js'

const DEFAULT_LOG_LIMIT = 300
const MAX_LOG_LIMIT = 5000

/**
 * GET /api/log?path=<repo>&limit=N
 * 获取仓库提交列表
 */
export async function handleGetLog(req, res, repoPath) {
  const rawLimit = new URL(req.url, `http://${req.headers.host}`).searchParams.get('limit')
  const parsedLimit = Number.parseInt(rawLimit ?? '', 10)
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), MAX_LOG_LIMIT)
    : DEFAULT_LOG_LIMIT

  const commits = await getCommitsWithDiff(repoPath, limit)
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(commits.map(c => ({
    hash: c.commit.oid,
    author: c.commit.author,
    timestamp: c.commit.timestamp,
    message: c.commit.message,
  }))))
}

/**
 * 规范化并校验仓库路径
 * @param {string|null} repoPath
 * @returns {string|null} 绝对路径；不合法时返回 null
 */
export function validateRepoPath(repoPath) {
  if (!repoPath || typeof repoPath !== 'string' || repoPath.includes('\0')) {
    return null
  }

  const normalized = resolve(repoPath)
  if (!isAbsolute(normalized)) return null

  try {
    if (!existsSync(join(normalized, '.git'))) return null
  } catch {
    return null
  }

  return normalized
}
