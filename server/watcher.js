import { watch } from 'node:fs'
import { join } from 'node:path'
import { runGit } from './git-utils.js'
import { parseNumstatLine, parseNumstat } from './lib/numstat-parser.js'
import { createTaggedLogger } from './lib/logger.js'
import { applyCommitsToStocks, pickBaselineLines } from '../shared/stock-builder.js'
import { loadCache, saveCache } from './services/cache.js'

const logger = createTaggedLogger('Watcher')

// 轮询兜底间隔（毫秒）；文件事件正常时由 fs.watch 即时触发
const POLL_INTERVAL = 30_000
const DEBOUNCE_MS = 300

// 活跃的监视任务: repoId -> { repoPath, repoName, lastHead, intervalId, clients, fsWatchers, checking, debounceTimer }
const activeWatchers = new Map()

/**
 * 获取当前 HEAD commit hash
 */
async function getHeadCommit(repoPath) {
  try {
    const output = await runGit(repoPath, ['rev-parse', 'HEAD'], { timeoutMs: 10_000, maxBuffer: 1024 * 1024 })
    return output.trim()
  } catch {
    return null
  }
}

/**
 * 获取指定 commit 的详细信息及文件差异
 * 使用 --numstat --reverse 一次性获取变更统计，避免 diff-tree 的 parent 假设错误
 */
async function getCommitWithDiff(repoPath, hash) {
  const parentHash = `${hash}~1`
  let parentExists = true
  try {
    await runGit(repoPath, ['cat-file', '-t', parentHash])
  } catch {
    parentExists = false
  }

  const logOutput = await runGit(repoPath, [
    'log', '-1',
    '--numstat', '--reverse',
    '--format=%H%x00%an%x00%at%x00%s',
    hash
  ])

  let currentCommit = null
  let files = []

  for (const line of logOutput.split('\n')) {
    if (!line.trim()) continue
    if (line.includes('\0')) {
      const [commitHash, author, timestamp, message] = line.split('\0')
      currentCommit = {
        oid: commitHash,
        message,
        author,
        timestamp: parseInt(timestamp)
      }
    } else {
      const parsed = parseNumstatLine(line)
      if (!parsed) continue
      if (parsed.isBinary) {
        logger.debug('skipped binary', { path: parsed.path, commit: currentCommit?.oid?.slice(0, 8) })
        continue
      }
      files.push({
        path: parsed.path,
        renamedFrom: parsed.renamedFrom,
        additions: parsed.additions,
        deletions: parsed.deletions,
      })
    }
  }

  // 兜底：如果上面没有获取到 files，尝试用 diff-tree
  if (files.length === 0) {
    let numstat
    if (!parentExists) {
      numstat = await runGit(repoPath, ['diff-tree', '--numstat', '--root', '-r', hash])
    } else {
      numstat = await runGit(repoPath, ['diff-tree', '--numstat', '-r', parentHash, hash])
    }
    files = parseNumstat(numstat).filter(f => !f.isBinary)
  }

  return {
    commit: currentCommit,
    files
  }
}

/**
 * 获取两个 commit 之间的新增 commits
 * 使用 --first-parent 保持与初始解析一致，避免 merge commit 引入额外 commits
 */
async function getNewCommits(repoPath, lastKnownHead) {
  try {
    const logOutput = await runGit(repoPath, [
      'log', `${lastKnownHead}..HEAD`, '--reverse',
      '--first-parent',
      '--format=%H%x00%an%x00%at%x00%s'
    ])

    if (!logOutput.trim()) return []

    const commits = []
    for (const line of logOutput.split('\n').filter(Boolean)) {
      const [hash, author, timestamp, message] = line.split('\0')
      commits.push({ hash, author, timestamp: parseInt(timestamp), message })
    }
    return commits
  } catch {
    return []
  }
}

/** 广播消息给仍处于 OPEN 的客户端 */
function broadcast(watcher, payload) {
  const message = JSON.stringify(payload)
  for (const client of watcher.clients) {
    if (client.readyState === 1) { // WebSocket.OPEN
      client.send(message)
    }
  }
}

/** 监听 .git 关键文件；失败时静默降级为轮询 */
function setupFsWatchers(repoId, watcher) {
  const paths = [
    join(watcher.repoPath, '.git', 'HEAD'),
    join(watcher.repoPath, '.git', 'refs', 'heads'),
    join(watcher.repoPath, '.git', 'packed-refs'),
  ]

  for (const path of paths) {
    try {
      const fsWatcher = watch(path, { persistent: false }, () => {
        if (watcher.debounceTimer) clearTimeout(watcher.debounceTimer)
        watcher.debounceTimer = setTimeout(() => {
          watcher.debounceTimer = null
          void checkForUpdates(repoId)
        }, DEBOUNCE_MS)
      })
      fsWatcher.on('error', () => {
        // 文件被删除/权限变化时停止该 watcher，轮询仍会兜底
        try { fsWatcher.close() } catch { /* ignore */ }
      })
      watcher.fsWatchers.push(fsWatcher)
    } catch {
      // 路径不存在或不支持监听，忽略
    }
  }
}

/**
 * 开始监视仓库
 */
export async function startWatching(repoId, repoPath, repoName, ws) {
  let watcher = activeWatchers.get(repoId)

  if (watcher) {
    // 已有监视任务，只需添加客户端
    watcher.clients.add(ws)
    logger.info('client added to existing watcher', { repoName, clients: watcher.clients.size })
    return
  }

  // 获取当前 HEAD
  const head = await getHeadCommit(repoPath)
  if (!head) {
    logger.error('failed to get HEAD', { repoName })
    return
  }

  // 创建新的监视任务
  watcher = {
    repoPath,
    repoName,
    lastHead: head,
    clients: new Set([ws]),
    intervalId: null,
    fsWatchers: [],
    checking: false,
    debounceTimer: null,
  }

  setupFsWatchers(repoId, watcher)

  // 轮询兜底（文件事件丢失、平台差异时仍可发现更新）
  watcher.intervalId = setInterval(() => {
    void checkForUpdates(repoId)
  }, POLL_INTERVAL)

  activeWatchers.set(repoId, watcher)
  logger.info('started watching', {
    repoName,
    head: head.slice(0, 8),
    fsWatchers: watcher.fsWatchers.length,
  })
}

/**
 * 停止客户端的监视
 */
export function stopWatching(ws) {
  for (const [repoId, watcher] of activeWatchers) {
    if (watcher.clients.has(ws)) {
      watcher.clients.delete(ws)
      logger.info('client removed', { repoName: watcher.repoName, clients: watcher.clients.size })

      // 如果没有客户端了，停止轮询与文件监听
      if (watcher.clients.size === 0) {
        clearInterval(watcher.intervalId)
        if (watcher.debounceTimer) clearTimeout(watcher.debounceTimer)
        for (const fsWatcher of watcher.fsWatchers) {
          try { fsWatcher.close() } catch { /* ignore */ }
        }
        activeWatchers.delete(repoId)
        logger.info('stopped watching (no clients)', { repoName: watcher.repoName })
      }
    }
  }
}

/**
 * 检查更新并推送
 */
async function checkForUpdates(repoId) {
  const watcher = activeWatchers.get(repoId)
  if (!watcher || watcher.checking) return

  watcher.checking = true
  const { repoPath, repoName, lastHead } = watcher

  try {
    const currentHead = await getHeadCommit(repoPath)
    if (!currentHead || currentHead === lastHead) {
      return // 没有变化
    }

    logger.info('new commits detected', {
      repoName,
      from: lastHead.slice(0, 8),
      to: currentHead.slice(0, 8),
    })

    // 历史重写（reset / rebase / amend）检测：lastHead 不再是 currentHead 的祖先
    let mergeBase = ''
    try {
      mergeBase = (await runGit(
        repoPath,
        ['merge-base', lastHead, currentHead],
        { timeoutMs: 10_000, maxBuffer: 1024 * 1024 },
      )).trim()
    } catch {
      mergeBase = ''
    }

    if (mergeBase !== lastHead) {
      watcher.lastHead = currentHead
      logger.warn('history rewritten, requesting full re-parse', { repoName })
      broadcast(watcher, {
        type: 'history_rewritten',
        repoId,
        repoName,
        repoPath,
        newHead: currentHead,
      })
      return
    }

    // 获取新增的 commits（使用 --first-parent 保持与初始解析一致）
    const newCommits = await getNewCommits(repoPath, lastHead)
    if (newCommits.length === 0) {
      // 空提交或过滤后的空集合，直接推进 HEAD
      watcher.lastHead = currentHead
      return
    }

    // 获取每个新 commit 的 diff（复用 getCommitWithDiff，内部已处理 --numstat）
    const commitDiffs = []
    for (const commit of newCommits) {
      const diff = await getCommitWithDiff(repoPath, commit.hash)
      if (diff.commit) {
        commitDiffs.push(diff)
      }
    }

    // 更新 lastHead
    watcher.lastHead = currentHead

    // 读取缓存中的基线，用于增量合并与推送给前端做新文件的 open 修正
    let cached = null
    try {
      cached = await loadCache(repoId)
    } catch (cacheErr) {
      logger.error('failed to read cache', { repoName, error: cacheErr.message })
    }

    // 推送给所有客户端（附带本批路径的基线子集）
    broadcast(watcher, {
      type: 'commits_update',
      repoId,
      repoName,
      commits: commitDiffs,
      newHead: currentHead,
      baselineLines: cached ? pickBaselineLines(commitDiffs, cached.baselineLines) : undefined,
    })

    logger.info('pushed new commits', {
      repoName,
      commits: commitDiffs.length,
      clients: watcher.clients.size,
    })

    // 同步磁盘缓存：合并增量 commits 并推进 lastHead，避免下次 start_parse 缓存失效全量重解析
    try {
      if (cached && Array.isArray(cached.stocks)) {
        const updatedStocks = applyCommitsToStocks(cached.stocks, commitDiffs, repoId, cached.baselineLines)
        await saveCache(repoId, {
          ...cached,
          lastHead: currentHead,
          stocks: updatedStocks,
          commitCount: (cached.commitCount || 0) + commitDiffs.length,
        })
      }
    } catch (cacheErr) {
      logger.error('failed to update cache', { repoName, error: cacheErr.message })
    }

  } catch (error) {
    logger.error('failed to check updates', { repoName, error: error.message })
  } finally {
    watcher.checking = false
  }
}

/**
 * 清理所有监视任务
 */
export function cleanupAllWatchers() {
  for (const watcher of activeWatchers.values()) {
    clearInterval(watcher.intervalId)
    if (watcher.debounceTimer) clearTimeout(watcher.debounceTimer)
    for (const fsWatcher of watcher.fsWatchers) {
      try { fsWatcher.close() } catch { /* ignore */ }
    }
    logger.info('cleaned up watcher', { repoName: watcher.repoName })
  }
  activeWatchers.clear()
}
