/**
 * Git 解析器 — commit 读取与基线行数
 *
 * 股票聚合逻辑（buildFileStocks / applyCommitsToStocks）已统一到 shared/stock-builder.js，
 * 前后端不再各自维护一份实现。
 */
import { runGit } from '../git-utils.js'
import { parseNumstatLine } from '../lib/numstat-parser.js'
import { createTaggedLogger } from '../lib/logger.js'
import { buildFileStocks } from '../../shared/stock-builder.js'

const logger = createTaggedLogger('Parser')

export { buildFileStocks }

/**
 * 用单次 git log 获取 commit 列表及每个 commit 的文件变更统计
 * --first-parent: 只沿第一父提交走，形成严格单链
 * --numstat: 直接输出每个 commit 的增删行数
 * --reverse: 按时间正序输出（旧 -> 新），与 buildFileStocks 一致
 *
 * @param {string} repoPath - Git 仓库路径
 * @param {number} [limit=300] - 最大 commit 数量
 * @returns {Promise<{commit: {oid: string, author: string, timestamp: number, message: string}, files: {path: string, additions: number, deletions: number, renamedFrom?: string}[]}[]>}
 */
export async function getCommitsWithDiff(repoPath, limit = 300) {
  const logOutput = await runGit(repoPath, [
    'log', `--max-count=${limit}`,
    '--first-parent',
    '--numstat',
    '--reverse',
    '--format=%H%x00%an%x00%at%x00%s',
  ])

  const commits = []
  let currentCommit = null
  let currentFiles = []
  let binarySkipped = 0
  let renameCount = 0

  for (const line of logOutput.split('\n')) {
    // git 输出结构为「格式行 -> 空行 -> numstat 行」，空行只跳过不 flush
    if (!line.trim()) continue

    if (line.includes('\0')) {
      if (currentCommit) {
        commits.push({ commit: currentCommit, files: currentFiles })
        currentFiles = []
      }
      const [hash, author, timestamp, message] = line.split('\0')
      currentCommit = {
        oid: hash,
        author,
        timestamp: parseInt(timestamp),
        message,
      }
    } else {
      const parsed = parseNumstatLine(line)
      if (!parsed) continue

      if (parsed.isBinary) {
        binarySkipped++
        logger.debug('skipped binary', { path: parsed.path, commit: currentCommit?.oid?.slice(0, 8) })
        continue
      }

      if (parsed.isRename) {
        renameCount++
        logger.debug('rename detected', {
          oldPath: parsed.renamedFrom,
          newPath: parsed.path,
          commit: currentCommit?.oid?.slice(0, 8),
        })
      }

      currentFiles.push({
        path: parsed.path,
        renamedFrom: parsed.renamedFrom,
        additions: parsed.additions,
        deletions: parsed.deletions,
      })
    }
  }

  if (currentCommit) {
    commits.push({ commit: currentCommit, files: currentFiles })
  }

  logger.info('parsed commits', {
    total: commits.length,
    binarySkipped,
    renameCount,
  })

  return commits
}

/**
 * 获取解析窗口起点（最老 commit 的父提交）各文件行数。
 *
 * 使用单次 `git grep -c -I -z -e '' <ref> -- .` 统计：
 * - 行数语义与 git 一致（无尾换行文件算 1 行，空文件为 0）
 * - `-I` 跳过二进制文件（与 numstat 解析保持一致）
 * - `-z` 以 NUL 分隔路径，避免特殊字符路径解析错误
 *
 * @param {string} repoPath
 * @param {string} oldestCommitHash
 * @returns {Promise<Record<string, number>>}
 */
export async function getBaselineLineCounts(repoPath, oldestCommitHash) {
  const ref = `${oldestCommitHash}^`

  let output
  try {
    output = await runGit(
      repoPath,
      ['grep', '-c', '-I', '-z', '-e', '', ref, '--', '.'],
      { timeoutMs: 120_000, maxBuffer: 32 * 1024 * 1024 },
    )
  } catch {
    // 根提交没有父提交，或仓库为空：基线为空
    return {}
  }

  /** @type {Record<string, number>} */
  const counts = {}
  const prefix = `${ref}:`
  let rest = output

  // 记录格式：<ref>:<path>\0<count>\n
  while (rest.length > 0) {
    const nul = rest.indexOf('\0')
    if (nul === -1) break

    const left = rest.slice(0, nul)
    const after = rest.slice(nul + 1)
    const newline = after.indexOf('\n')
    const countText = newline === -1 ? after : after.slice(0, newline)
    rest = newline === -1 ? '' : after.slice(newline + 1)

    if (!left.startsWith(prefix)) continue
    const path = left.slice(prefix.length)
    const count = Number.parseInt(countText, 10)
    if (path && Number.isFinite(count)) {
      counts[path] = count
    }
  }

  logger.debug('baseline line counts', {
    ref,
    files: Object.keys(counts).length,
  })

  return counts
}
