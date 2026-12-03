/**
 * 股票（文件）聚合器 — 前后端共享的唯一实现。
 *
 * 全量构建与增量合并使用同一套状态规则：
 * - delisted：当前行数为 0 且最后一次变更是删除
 * - ipo：窗口内首次出现且只有一根蜡烛（且窗口开始前不存在）
 * - active：其余情况
 *
 * 与旧实现相比，退市状态不再“粘性”：文件删除后重新创建会回到 active。
 */
import { createCandle, calcChangePercent, generateTicker } from './kline-core.js'

/**
 * @param {number} currentLines
 * @param {{ deletions: number }|undefined} lastCandle
 * @param {number} candleCount
 * @param {boolean} preexisting
 * @returns {'active'|'ipo'|'delisted'}
 */
function computeStatus(currentLines, lastCandle, candleCount, preexisting) {
  if (currentLines === 0 && lastCandle && lastCandle.deletions > 0) return 'delisted'
  if (candleCount === 1 && !preexisting) return 'ipo'
  return 'active'
}

/** 与蜡烛上的 commitHash（8 位短 hash）保持一致的 CommitInfo */
function shortCommit(commit) {
  return {
    oid: commit.oid.slice(0, 8),
    message: commit.message,
    author: commit.author,
    timestamp: commit.timestamp,
  }
}

/**
 * @param {Record<string, number>|Map<string, number>|undefined} baselineLines
 * @param {string} path
 * @returns {number}
 */
function getBaseline(baselineLines, path) {
  if (!baselineLines) return 0
  if (baselineLines instanceof Map) return baselineLines.get(path) ?? 0
  return baselineLines[path] ?? 0
}

function hasBaseline(baselineLines, path) {
  if (!baselineLines) return false
  if (baselineLines instanceof Map) return baselineLines.has(path)
  return Object.prototype.hasOwnProperty.call(baselineLines, path)
}

/**
 * 从完整基线中挑出某批 commit 涉及路径的子集，供增量推送/增量合并使用。
 * @param {Array<object>} commits
 * @param {Record<string, number>|Map<string, number>|undefined} baselineLines
 * @returns {Record<string, number>|undefined}
 */
export function pickBaselineLines(commits, baselineLines) {
  if (!baselineLines) return undefined
  const pick = (path) => {
    if (!path) return undefined
    if (baselineLines instanceof Map) return baselineLines.get(path)
    return Object.prototype.hasOwnProperty.call(baselineLines, path) ? baselineLines[path] : undefined
  }

  const subset = {}
  let any = false
  for (const diff of commits) {
    for (const file of diff.files) {
      for (const path of [file.path, file.renamedFrom]) {
        const value = pick(path)
        if (value !== undefined) {
          subset[path] = value
          any = true
        }
      }
    }
  }
  return any ? subset : undefined
}

/**
 * 从 commit 列表构建文件股票数据（全量）
 *
 * @param {{ commit: {oid: string, message: string, author: string, timestamp: number}, files: Array<{path: string, additions: number, deletions: number, renamedFrom?: string, oldContent?: string, newContent?: string}> }[]} commits
 *   时间正序（旧 -> 新）
 * @param {string} [repoId]
 * @param {Record<string, number>|Map<string, number>} [baselineLines]
 *   窗口起点（最老 commit 的父提交）各文件行数；用于修正截断窗口导致的“市值失真”
 * @returns {Array<object>}
 */
export function buildFileStocks(commits, repoId = '', baselineLines) {
  /** @type {Map<string, any>} */
  const fileData = new Map()
  const chronological = commits

  for (let i = 0; i < chronological.length; i++) {
    const diff = chronological[i]
    const { commit, files } = diff

    for (const file of files) {
      // 重命名：把旧路径 state 迁移到新路径（资产过户）
      if (file.renamedFrom && file.path !== file.renamedFrom) {
        const oldState = fileData.get(file.renamedFrom)
        if (oldState) {
          fileData.delete(file.renamedFrom)
          oldState.path = file.path
          fileData.set(file.path, oldState)
        } else {
          // 旧路径在窗口内没有出现过，但可能存在于窗口起点基线中
          const base = getBaseline(baselineLines, file.renamedFrom)
          if (base > 0) {
            fileData.set(file.path, {
              path: file.path,
              candles: [],
              currentLines: base,
              preexisting: true,
              totalAdditions: 0,
              totalDeletions: 0,
            })
          }
        }
      }

      let state = fileData.get(file.path)

      if (!state) {
        const base = getBaseline(baselineLines, file.path)
        state = {
          path: file.path,
          candles: [],
          currentLines: base,
          preexisting: base > 0,
          totalAdditions: 0,
          totalDeletions: 0,
        }
        fileData.set(file.path, state)
      }

      const open = state.currentLines
      const change = file.additions - file.deletions
      const close = Math.max(0, open + change)

      state.candles.push(createCandle(commit, file, open, close))
      state.currentLines = close
      state.totalAdditions += file.additions
      state.totalDeletions += file.deletions
    }
  }

  const stocks = []

  for (const [, state] of fileData) {
    if (state.candles.length === 0) continue

    const firstCandle = state.candles[0]
    const lastCandle = state.candles[state.candles.length - 1]

    stocks.push({
      path: state.path,
      ticker: generateTicker(state.path),
      candles: state.candles,
      currentLines: state.currentLines,
      status: computeStatus(state.currentLines, lastCandle, state.candles.length, state.preexisting),
      firstCommit: {
        oid: firstCandle.commitHash,
        message: firstCandle.commitMessage,
        author: firstCandle.author,
        timestamp: firstCandle.time,
      },
      lastCommit: {
        oid: lastCandle.commitHash,
        message: lastCandle.commitMessage,
        author: lastCandle.author,
        timestamp: lastCandle.time,
      },
      totalAdditions: state.totalAdditions,
      totalDeletions: state.totalDeletions,
      changePercent: calcChangePercent(lastCandle),
      repoId,
    })
  }

  stocks.sort((a, b) => b.currentLines - a.currentLines)
  return stocks
}

/**
 * 将增量 commits 合并到现有 stocks 中（不可变更新）。
 * 与 buildFileStocks 使用同一状态规则；增量 commits 需按时间正序。
 *
 * @param {Array<object>} existingStocks
 * @param {Array<object>} newCommits
 * @param {string} repoId
 * @param {Record<string, number>|Map<string, number>|undefined} [baselineLines]
 *   本批 commit 涉及路径的窗口起点基线子集
 * @returns {Array<object>}
 */
export function applyCommitsToStocks(existingStocks, newCommits, repoId, baselineLines) {
  const stockMap = new Map(existingStocks.map(s => [s.path, s]))
  // 记录已拷贝过的 path，避免同一次合并中对同一 stock 重复拷贝
  const copied = new Set()

  /** 取 path 对应的 stock 的可写拷贝（首次访问时浅拷贝 + 复制 candles） */
  const mutableCopy = (path) => {
    const stock = stockMap.get(path)
    if (!stock) return undefined
    if (!copied.has(path)) {
      const copy = { ...stock, candles: [...stock.candles] }
      stockMap.set(path, copy)
      copied.add(path)
      return copy
    }
    return stock
  }

  for (const diff of newCommits) {
    const { commit, files } = diff

    for (const file of files) {
      // 重命名：把旧路径的 stock 迁移到新路径
      if (file.renamedFrom && file.path !== file.renamedFrom && stockMap.has(file.renamedFrom)) {
        const oldStock = mutableCopy(file.renamedFrom)
        stockMap.delete(file.renamedFrom)
        copied.delete(file.renamedFrom)
        oldStock.path = file.path
        oldStock.ticker = generateTicker(file.path)
        stockMap.set(file.path, oldStock)
        copied.add(file.path)
      } else if (
        file.renamedFrom &&
        file.path !== file.renamedFrom &&
        !stockMap.has(file.path) &&
        hasBaseline(baselineLines, file.renamedFrom)
      ) {
        // 旧路径在本次增量之前不在 stocks 中，但存在于窗口起点基线
        const base = getBaseline(baselineLines, file.renamedFrom)
        const stock = {
          path: file.path,
          ticker: generateTicker(file.path),
          candles: [],
          currentLines: base,
          status: 'active',
          firstCommit: shortCommit(commit),
          lastCommit: shortCommit(commit),
          totalAdditions: 0,
          totalDeletions: 0,
          changePercent: 0,
          repoId,
        }
        stockMap.set(file.path, stock)
        copied.add(file.path)
      }

      let stock = mutableCopy(file.path)

      if (!stock) {
        const preexisting = hasBaseline(baselineLines, file.path)
        const open = getBaseline(baselineLines, file.path)
        const close = Math.max(0, open + file.additions - file.deletions)
        const candle = createCandle(commit, file, open, close)
        stock = {
          path: file.path,
          ticker: generateTicker(file.path),
          candles: [candle],
          currentLines: close,
          status: computeStatus(close, candle, 1, preexisting),
          firstCommit: shortCommit(commit),
          lastCommit: shortCommit(commit),
          totalAdditions: file.additions,
          totalDeletions: file.deletions,
          changePercent: calcChangePercent(candle),
          repoId,
        }
        stockMap.set(file.path, stock)
      } else {
        const open = stock.currentLines
        const change = file.additions - file.deletions
        const close = Math.max(0, open + change)
        const candle = createCandle(commit, file, open, close)

        stock.candles.push(candle)
        stock.currentLines = close
        stock.totalAdditions += file.additions
        stock.totalDeletions += file.deletions
        stock.lastCommit = shortCommit(commit)
        stock.status = computeStatus(close, candle, stock.candles.length, stock.status === 'ipo' ? false : true)
        stock.changePercent = calcChangePercent(candle)
      }
    }
  }

  const result = Array.from(stockMap.values())
  result.sort((a, b) => b.currentLines - a.currentLines)
  return result
}
