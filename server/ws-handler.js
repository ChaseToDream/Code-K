/**
 * WebSocket 处理器 — 消息路由与解析任务编排
 */
import { existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { startWatching, stopWatching } from './watcher.js'
import { getCommitsWithDiff, getBaselineLineCounts, buildFileStocks } from './services/parser.js'
import { generateRepoId } from '../shared/kline-core.js'
import { handleRequestDiff } from './routes/diff.js'
import { loadCache, saveCache, getHeadCommit } from './services/cache.js'

/**
 * 校验 repoPath 合法性（WebSocket 层）：绝对路径、无遍历、真实目录
 * @param {string} repoPath
 * @returns {string|null} 校验通过返回规范化路径，否则返回 null
 */
export function validateRepoPathForWS(repoPath) {
  if (!repoPath || typeof repoPath !== 'string') return null

  // 禁止 null 字节
  if (repoPath.includes('\0')) return null

  const normalized = resolve(repoPath)

  // 必须是绝对路径（Windows / Unix）
  if (!normalized.startsWith(sep) && !/^[A-Za-z]:[\\/]/.test(normalized)) {
    return null
  }

  // 校验是否为真实目录
  try {
    if (!existsSync(join(normalized, '.git'))) return null
  } catch {
    return null
  }

  return normalized
}

// 活跃的解析任务: repoId -> { ws, repoId, task, abortController }
// 以 repoId 为 key，支持同一 WebSocket 连接上多个仓库并发解析
const activeParses = new Map()

/**
 * 设置 WebSocket 服务器
 *
 * @param {import('ws').WebSocketServer} wss
 * @param {{ authToken?: string, isOriginAllowed?: (origin: string|undefined) => boolean }} [options]
 */
export function setupWebSocket(wss, options = {}) {
  const authToken = options.authToken || ''
  const isOriginAllowed = options.isOriginAllowed || (() => true)

  wss.on('connection', (ws, req) => {
    const origin = req.headers.origin
    if (!isOriginAllowed(origin)) {
      console.warn('[WebSocket] Rejected connection from origin:', origin)
      ws.close(1008, 'Origin not allowed')
      return
    }

    if (authToken) {
      let token
      try {
        token = new URL(req.url || '/', 'http://localhost').searchParams.get('token') || ''
      } catch {
        token = ''
      }
      if (token !== authToken) {
        console.warn('[WebSocket] Rejected connection with invalid token')
        ws.close(1008, 'Unauthorized')
        return
      }
    }

    console.log('[WebSocket] Client connected')

    ws.on('message', async (data) => {
      try {
        const message = JSON.parse(data.toString())
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
          ws.send(JSON.stringify({
            type: 'error',
            message: '无效的消息格式',
            code: 'UNKNOWN_TYPE'
          }))
          return
        }
        console.log('[WebSocket] Received:', message.type)

        switch (message.type) {
          case 'start_parse':
            await handleStartParse(ws, message)
            break
          case 'stop_parse':
            handleStopParse(ws, message)
            break
          case 'request_diff':
            await handleRequestDiff(ws, message)
            break
          default:
            ws.send(JSON.stringify({
              type: 'error',
              message: `Unknown message type: ${message.type}`,
              code: 'UNKNOWN_TYPE'
            }))
        }
      } catch (error) {
        console.error('[WebSocket] Error processing message:', error)
        ws.send(JSON.stringify({
          type: 'error',
          message: error.message,
          code: 'PROCESSING_ERROR'
        }))
      }
    })

    ws.on('close', () => {
      console.log('[WebSocket] Client disconnected')
      cleanupParses(ws)
      stopWatching(ws)
    })

    ws.on('error', (error) => {
      console.error('[WebSocket] Connection error:', error)
      cleanupParses(ws)
      stopWatching(ws)
    })
  })
}

/**
 * 开始解析仓库 — 优先使用缓存
 */
async function handleStartParse(ws, message) {
  const { repoPath: rawRepoPath, repoName: rawRepoName } = message

  const requestedMaxCommits = Number(message.maxCommits)
  const maxCommits = Number.isInteger(requestedMaxCommits) && requestedMaxCommits > 0
    ? Math.min(requestedMaxCommits, 5000)
    : 300
  const repoName = typeof rawRepoName === 'string' && rawRepoName.trim()
    ? rawRepoName.trim().slice(0, 200)
    : 'repo'

  const repoPath = validateRepoPathForWS(rawRepoPath)
  if (!repoPath) {
    ws.send(JSON.stringify({
      type: 'error',
      message: '不是有效的Git仓库或路径不合法',
      code: 'INVALID_REPO'
    }))
    return
  }

  const repoId = generateRepoId(repoPath)

  // 同一仓库重复 start_parse：abort 旧任务重开，并给前端补发 parse_stopped（带 repoId）
  const replaced = stopExistingParse(repoId)
  if (replaced && replaced.ws.readyState === 1) {
    replaced.ws.send(JSON.stringify({ type: 'parse_stopped', repoId }))
  }

  ws.send(JSON.stringify({
    type: 'parse_started',
    repoId,
    repoName
  }))

  // 检查磁盘缓存：HEAD、解析范围与 schema 必须同时匹配
  const cached = loadCache(repoId)
  if (cached && cached.stocks && cached.stocks.length > 0) {
    const currentHead = await getHeadCommit(repoPath)
    const rangeMatches = cached.maxCommits === maxCommits
    const headMatches = !!currentHead && cached.lastHead === currentHead

    if (rangeMatches && headMatches) {
      // 缓存命中：HEAD 与解析范围均未变，直接返回
      console.log(`[Cache] Hit for ${repoName}: ${cached.stocks.length} stocks, ${cached.commitCount} commits`)
      ws.send(JSON.stringify({
        type: 'complete',
        repoId,
        repoName,
        stocks: cached.stocks,
        totalCommits: cached.commitCount,
        totalTime: 0,
        fromCache: true,
      }))
      // 启动监视
      startWatching(repoId, repoPath, repoName, ws)
      return
    }

    console.log(
      `[Cache] Stale for ${repoName} (rangeMatches=${rangeMatches}, headMatches=${headMatches}), will re-parse`
    )
  }

  // 缓存未命中，开始解析
  const abortController = new AbortController()
  const parseTask = parseRepoAsync(ws, repoId, repoPath, repoName, maxCommits, abortController)
  activeParses.set(repoId, { ws, repoId, task: parseTask, abortController })
}

/**
 * 停止解析
 * 消息契约: { type:'stop_parse', repoPath? }
 * - 带 repoPath：只停止该仓库的解析任务，回 { type:'parse_stopped', repoId }
 * - 不带 repoPath：停止该连接上的所有解析任务（向后兼容），每个任务回一条 parse_stopped
 */
function handleStopParse(ws, message) {
  const rawRepoPath = message?.repoPath

  if (rawRepoPath && typeof rawRepoPath === 'string') {
    // 与 start_parse 相同的规范化方式生成 repoId（不强制要求 .git 存在，允许停止路径已失效的任务）
    const repoId = generateRepoId(resolve(rawRepoPath))
    stopExistingParse(repoId)
    ws.send(JSON.stringify({ type: 'parse_stopped', repoId }))
    return
  }

  const stoppedRepoIds = stopParsesForWs(ws)
  if (stoppedRepoIds.length === 0) {
    ws.send(JSON.stringify({ type: 'parse_stopped' }))
  } else {
    for (const repoId of stoppedRepoIds) {
      ws.send(JSON.stringify({ type: 'parse_stopped', repoId }))
    }
  }
}

/**
 * 异步解析仓库 — 分阶段推送进度和结果
 */
async function parseRepoAsync(ws, repoId, repoPath, repoName, maxCommits, abortController) {
  const startTime = Date.now()

  try {
    ws.send(JSON.stringify({
      type: 'progress',
      repoId,
      phase: 'parsing',
      current: 0,
      total: 1,
      message: '正在获取提交记录...'
    }))

    const commits = await getCommitsWithDiff(repoPath, maxCommits)

    if (abortController.signal.aborted) return

    // 窗口起点基线：修正截断窗口导致的“当前行数只反映窗口内净变化”
    let baselineLines = {}
    if (commits.length > 0) {
      ws.send(JSON.stringify({
        type: 'progress',
        repoId,
        phase: 'reading',
        current: 0,
        total: 1,
        message: '正在计算窗口起点基线...'
      }))
      baselineLines = await getBaselineLineCounts(repoPath, commits[0].commit.oid)
      if (abortController.signal.aborted) return
    }

    ws.send(JSON.stringify({
      type: 'progress',
      repoId,
      phase: 'diffing',
      current: commits.length,
      total: commits.length,
      message: `已获取 ${commits.length} 次提交差异`
    }))

    // 分批推送部分结果（每 10 个 commit 一批），避免阻塞事件循环
    // 每批传入累积切片 commits.slice(0, i + BATCH_SIZE)，保证前端股票列表单调增长、不闪烁。
    // NOTE: 每批调用 buildFileStocks 会重新遍历所有已处理 commits。
    // 对于大仓库（>1000 commits），应考虑改为增量构建或移入 Worker Thread。
    const BATCH_SIZE = 10
    for (let i = 0; i < commits.length; i += BATCH_SIZE) {
      if (abortController.signal.aborted) return

      const processed = Math.min(i + BATCH_SIZE, commits.length)
      const partialCommits = commits.slice(0, processed)

      // 使用 setImmediate 将 CPU 密集型计算放到下一个事件循环 tick，避免阻塞
      const stocks = await new Promise((resolve) => {
        setImmediate(() => {
          resolve(buildFileStocks(partialCommits, repoId, baselineLines))
        })
      })

      ws.send(JSON.stringify({
        type: 'partial',
        repoId,
        stocks,
        latestCommit: partialCommits[partialCommits.length - 1]
      }))

      // 按已处理 commit 数/总数推算剩余时间（秒）
      const elapsedSeconds = (Date.now() - startTime) / 1000
      const estimatedTimeRemaining = Math.max(0, Math.round(
        ((commits.length - processed) * (elapsedSeconds / processed))
      ))

      ws.send(JSON.stringify({
        type: 'progress',
        repoId,
        phase: 'building',
        current: processed,
        total: commits.length,
        message: `正在生成K线数据 ${processed}/${commits.length}...`,
        estimatedTimeRemaining
      }))

      await new Promise(r => setTimeout(r, 0))
    }

    if (abortController.signal.aborted) return

    // 最终完整构建也使用 setImmediate 避免阻塞
    const finalStocks = await new Promise((resolve) => {
      setImmediate(() => {
        resolve(buildFileStocks(commits, repoId, baselineLines))
      })
    })

    const totalTime = Date.now() - startTime

    // 先落盘缓存再发 complete：确保客户端收到完成态后立即重新打开时必然命中，
    // 避免“刚解析完又全量重解析”的竞态。
    try {
      const currentHead = await getHeadCommit(repoPath)
      saveCache(repoId, {
        repoName,
        repoPath,
        lastHead: currentHead,
        maxCommits,
        stocks: finalStocks,
        commitCount: commits.length,
      })
    } catch (cacheErr) {
      console.error('[Cache] Failed to persist parse result:', cacheErr.message)
    }

    ws.send(JSON.stringify({
      type: 'complete',
      repoId,
      repoName,
      stocks: finalStocks,
      totalCommits: commits.length,
      totalTime
    }))

    console.log(`[WebSocket] Parse complete for ${repoName}: ${commits.length} commits, ${finalStocks.length} stocks, ${totalTime}ms`)

    // 解析完成后启动实时监视
    await startWatching(repoId, repoPath, repoName, ws)

  } catch (error) {
    console.error('[WebSocket] Parse error:', error)
    ws.send(JSON.stringify({
      type: 'error',
      repoId,
      message: error.message,
      code: 'PARSE_FAILED'
    }))
  } finally {
    // 仅当 map 中仍是当前任务时才删除，避免误删同仓库重开的新任务
    if (activeParses.get(repoId)?.abortController === abortController) {
      activeParses.delete(repoId)
    }
  }
}

/**
 * 停止指定仓库的解析任务
 * @param {string} repoId
 * @returns {{ ws: object, repoId: string, abortController: AbortController }|null} 被停止的任务，不存在时返回 null
 */
function stopExistingParse(repoId) {
  const existing = activeParses.get(repoId)
  if (!existing) return null
  existing.abortController.abort()
  activeParses.delete(repoId)
  return existing
}

/**
 * 停止指定连接上的所有解析任务
 * @returns {string[]} 被停止的 repoId 列表
 */
function stopParsesForWs(ws) {
  const stopped = []
  for (const [repoId, entry] of activeParses) {
    if (entry.ws === ws) {
      entry.abortController.abort()
      activeParses.delete(repoId)
      stopped.push(repoId)
    }
  }
  return stopped
}

/**
 * 清理解析任务（连接关闭/出错时停止该连接上的所有解析）
 */
function cleanupParses(ws) {
  stopParsesForWs(ws)
}