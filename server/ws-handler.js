/**
 * WebSocket 处理器 — 消息路由与解析任务编排
 *
 * 同一仓库的解析任务在多个客户端之间共享：
 *  - 后加入的客户端只订阅已有任务，不会打断先到的客户端
 *  - 进度 / 增量 / 完成结果广播给全部订阅者
 *  - 只有最后一个订阅者离开（或解析范围变化）时才真正中断任务
 */
import { existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { startWatching, stopWatching } from './watcher.js'
import { getCommitsWithDiff, getBaselineLineCounts, buildFileStocks } from './services/parser.js'
import { pickBaselineLines } from '../shared/stock-builder.js'
import { generateRepoId } from '../shared/kline-core.js'
import { handleRequestDiff } from './routes/diff.js'
import { loadCache, saveCache, getHeadCommit } from './services/cache.js'
import { createTaggedLogger } from './lib/logger.js'

const logger = createTaggedLogger('WS')
const parseLogger = createTaggedLogger('Parse')

/** WebSocket.OPEN */
const WS_OPEN = 1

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

/**
 * 活跃的共享解析任务
 * repoId -> {
 *   repoId, repoPath, repoName, maxCommits,
 *   subscribers: Set<WebSocket>,
 *   abortController: AbortController,
 *   task: Promise<void>|null,
 * }
 */
const activeParses = new Map()

function send(ws, payload) {
  if (ws.readyState === WS_OPEN) {
    ws.send(JSON.stringify(payload))
  }
}

/** 广播给某个解析任务的全部订阅者 */
function broadcast(entry, payload) {
  const message = JSON.stringify(payload)
  for (const client of entry.subscribers) {
    if (client.readyState === WS_OPEN) {
      client.send(message)
    }
  }
}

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
      logger.warn('rejected connection: origin not allowed', { origin })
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
        logger.warn('rejected connection: invalid token')
        ws.close(1008, 'Unauthorized')
        return
      }
    }

    logger.info('client connected', { clients: wss.clients.size })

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
        logger.debug('message received', { type: message.type })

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
        logger.error('failed to process message', { error: error.message })
        ws.send(JSON.stringify({
          type: 'error',
          message: error.message,
          code: 'PROCESSING_ERROR'
        }))
      }
    })

    ws.on('close', () => {
      logger.info('client disconnected', { clients: wss.clients.size })
      cleanupParses(ws)
      stopWatching(ws)
    })

    ws.on('error', (error) => {
      logger.error('connection error', { error: error.message })
      cleanupParses(ws)
      stopWatching(ws)
    })
  })
}

/** 创建一个共享解析任务条目 */
function createParseEntry(repoId, repoPath, repoName, maxCommits, clients) {
  return {
    repoId,
    repoPath,
    repoName,
    maxCommits,
    subscribers: new Set(clients),
    abortController: new AbortController(),
    task: null,
  }
}

/** 注册任务、广播 parse_started 并启动执行 */
function startParseEntry(entry) {
  activeParses.set(entry.repoId, entry)
  broadcast(entry, {
    type: 'parse_started',
    repoId: entry.repoId,
    repoName: entry.repoName,
  })
  entry.task = runParseEntry(entry)
}

/**
 * 开始解析仓库 — 同一仓库已有任务时改为订阅（解析范围相同），
 * 解析范围不同则以最新请求为准，迁移原订阅者后重启。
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
    send(ws, {
      type: 'error',
      message: '不是有效的Git仓库或路径不合法',
      code: 'INVALID_REPO'
    })
    return
  }

  const repoId = generateRepoId(repoPath)
  const existing = activeParses.get(repoId)

  if (existing) {
    if (existing.maxCommits === maxCommits) {
      // 订阅已有任务：只通知新客户端，不清空 / 打断其他订阅者
      existing.subscribers.add(ws)
      send(ws, { type: 'parse_started', repoId, repoName })
      parseLogger.info('client joined running parse', {
        repoName,
        repoId,
        subscribers: existing.subscribers.size,
      })
      return
    }

    // 解析范围不同：以新请求为准，原订阅者一起迁移到新任务
    const previousClients = [...existing.subscribers]
    existing.abortController.abort()
    activeParses.delete(repoId)
    for (const client of previousClients) {
      send(client, { type: 'parse_stopped', repoId })
    }
    parseLogger.info('restart parse with new range', {
      repoName,
      repoId,
      previousMaxCommits: existing.maxCommits,
      maxCommits,
    })

    const entry = createParseEntry(
      repoId, repoPath, repoName, maxCommits, [...previousClients, ws],
    )
    startParseEntry(entry)
    return
  }

  const entry = createParseEntry(repoId, repoPath, repoName, maxCommits, [ws])
  startParseEntry(entry)
}

/**
 * 停止解析
 * 消息契约: { type:'stop_parse', repoPath? }
 * - 带 repoPath：该连接退订指定仓库（其他客户端仍在解析时任务继续）
 * - 不带 repoPath：退订该连接上的所有解析任务，每个任务回一条 parse_stopped
 */
function handleStopParse(ws, message) {
  const rawRepoPath = message?.repoPath

  if (rawRepoPath && typeof rawRepoPath === 'string') {
    // 与 start_parse 相同的规范化方式生成 repoId（不强制要求 .git 存在，允许停止路径已失效的任务）
    const repoId = generateRepoId(resolve(rawRepoPath))
    const entry = activeParses.get(repoId)

    if (entry) {
      entry.subscribers.delete(ws)
      send(ws, { type: 'parse_stopped', repoId })
      if (entry.subscribers.size === 0) {
        entry.abortController.abort()
        activeParses.delete(repoId)
        parseLogger.info('parse aborted: no subscribers left', { repoId, repoName: entry.repoName })
      }
    } else {
      // 任务已结束：仍回 ack，避免前端停留在 parsing 状态
      send(ws, { type: 'parse_stopped', repoId })
    }
    return
  }

  const stoppedRepoIds = stopParsesForWs(ws)
  if (stoppedRepoIds.length === 0) {
    send(ws, { type: 'parse_stopped' })
  } else {
    for (const repoId of stoppedRepoIds) {
      send(ws, { type: 'parse_stopped', repoId })
    }
  }
}

/**
 * 执行共享解析任务（先查磁盘缓存，未命中再全量解析）
 */
async function runParseEntry(entry) {
  const { repoId, repoPath, repoName, maxCommits, abortController } = entry

  try {
    // 检查磁盘缓存：HEAD、解析范围与 schema 必须同时匹配
    const cached = await loadCache(repoId)
    if (abortController.signal.aborted) return

    if (cached && cached.stocks && cached.stocks.length > 0) {
      const currentHead = await getHeadCommit(repoPath)
      if (abortController.signal.aborted) return

      const rangeMatches = cached.maxCommits === maxCommits
      const headMatches = !!currentHead && cached.lastHead === currentHead

      if (rangeMatches && headMatches) {
        parseLogger.info('cache hit', {
          repoName,
          repoId,
          stocks: cached.stocks.length,
          commits: cached.commitCount,
          subscribers: entry.subscribers.size,
        })
        broadcast(entry, {
          type: 'complete',
          repoId,
          repoName,
          stocks: cached.stocks,
          totalCommits: cached.commitCount,
          totalTime: 0,
          fromCache: true,
        })
        // 完成态立即出队，避免新请求订阅到一个不再产出 complete 的任务
        if (activeParses.get(repoId) === entry) activeParses.delete(repoId)
        await attachWatchers(entry)
        return
      }

      parseLogger.debug('cache stale, re-parsing', {
        repoName,
        repoId,
        rangeMatches,
        headMatches,
      })
    }

    await parseRepoAsync(entry)
  } catch (error) {
    parseLogger.error('parse task failed', { repoName, repoId, error: error.message })
    broadcast(entry, {
      type: 'error',
      repoId,
      message: error.message,
      code: 'PARSE_FAILED'
    })
  } finally {
    if (activeParses.get(repoId) === entry) activeParses.delete(repoId)
  }
}

/**
 * 异步解析仓库 — 分阶段推送进度和结果（广播给全部订阅者）
 */
async function parseRepoAsync(entry) {
  const { repoId, repoPath, repoName, maxCommits, abortController } = entry
  const startTime = Date.now()

  parseLogger.info('parse started', {
    repoName,
    repoId,
    maxCommits,
    subscribers: entry.subscribers.size,
  })

  try {
    broadcast(entry, {
      type: 'progress',
      repoId,
      phase: 'parsing',
      current: 0,
      total: 1,
      message: '正在获取提交记录...'
    })

    const commits = await getCommitsWithDiff(repoPath, maxCommits)

    if (abortController.signal.aborted) return

    // 窗口起点基线：修正截断窗口导致的“当前行数只反映窗口内净变化”
    let baselineLines = {}
    if (commits.length > 0) {
      broadcast(entry, {
        type: 'progress',
        repoId,
        phase: 'reading',
        current: 0,
        total: 1,
        message: '正在计算窗口起点基线...'
      })
      baselineLines = await getBaselineLineCounts(repoPath, commits[0].commit.oid)
      if (abortController.signal.aborted) return
    }

    broadcast(entry, {
      type: 'progress',
      repoId,
      phase: 'diffing',
      current: commits.length,
      total: commits.length,
      message: `已获取 ${commits.length} 次提交差异`
    })

    // 分批推送增量 commits（每 10 个一批），由前端增量合并。
    // 服务端不再为每批全量重建 stocks，避免 O(n²) CPU 与全量快照带宽。
    const BATCH_SIZE = 10
    for (let i = 0; i < commits.length; i += BATCH_SIZE) {
      if (abortController.signal.aborted) return

      const processed = Math.min(i + BATCH_SIZE, commits.length)
      const batch = commits.slice(i, processed)

      broadcast(entry, {
        type: 'partial_delta',
        repoId,
        commits: batch,
        baselineLines: pickBaselineLines(batch, baselineLines),
      })

      // 按已处理 commit 数/总数推算剩余时间（秒）
      const elapsedSeconds = (Date.now() - startTime) / 1000
      const estimatedTimeRemaining = Math.max(0, Math.round(
        ((commits.length - processed) * (elapsedSeconds / processed))
      ))

      broadcast(entry, {
        type: 'progress',
        repoId,
        phase: 'building',
        current: processed,
        total: commits.length,
        message: `正在生成K线数据 ${processed}/${commits.length}...`,
        estimatedTimeRemaining
      })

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
      await saveCache(repoId, {
        repoName,
        repoPath,
        lastHead: currentHead,
        maxCommits,
        baselineLines,
        stocks: finalStocks,
        commitCount: commits.length,
      })
    } catch (cacheErr) {
      parseLogger.error('failed to persist parse result', {
        repoName,
        error: cacheErr.message,
      })
    }

    broadcast(entry, {
      type: 'complete',
      repoId,
      repoName,
      stocks: finalStocks,
      totalCommits: commits.length,
      totalTime
    })

    parseLogger.info('parse complete', {
      repoName,
      repoId,
      commits: commits.length,
      stocks: finalStocks.length,
      durationMs: totalTime,
      subscribers: entry.subscribers.size,
    })

    // 完成态立即出队，避免新请求订阅到一个不再产出 complete 的任务
    if (activeParses.get(repoId) === entry) activeParses.delete(repoId)

    // 解析完成后启动实时监视（为每个订阅者建立 watcher 订阅）
    await attachWatchers(entry)

  } catch (error) {
    parseLogger.error('parse failed', { repoName, repoId, error: error.message })
    broadcast(entry, {
      type: 'error',
      repoId,
      message: error.message,
      code: 'PARSE_FAILED'
    })
  }
}

/**
 * 为任务的全部在线订阅者挂上仓库监视（startWatching 内部按客户端去重）
 */
async function attachWatchers(entry) {
  for (const client of [...entry.subscribers]) {
    if (client.readyState !== WS_OPEN) continue
    try {
      await startWatching(entry.repoId, entry.repoPath, entry.repoName, client)
    } catch (err) {
      logger.warn('failed to start watcher', {
        repoName: entry.repoName,
        error: err.message,
      })
    }
  }
}

/**
 * 退订指定连接上的所有解析任务
 * @returns {string[]} 被退订的 repoId 列表
 */
function stopParsesForWs(ws) {
  const stopped = []
  for (const [repoId, entry] of activeParses) {
    if (!entry.subscribers.has(ws)) continue

    entry.subscribers.delete(ws)
    stopped.push(repoId)

    if (entry.subscribers.size === 0) {
      entry.abortController.abort()
      activeParses.delete(repoId)
      parseLogger.info('parse aborted: no subscribers left', { repoId, repoName: entry.repoName })
    }
  }
  return stopped
}

/**
 * 清理解析任务（连接关闭/出错时退订该连接上的所有任务）
 */
function cleanupParses(ws) {
  stopParsesForWs(ws)
}
