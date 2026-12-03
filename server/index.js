/**
 * Code-K 后端入口 — HTTP 路由 + WebSocket 服务器
 *
 * 安全基线：
 *  - 默认仅监听回环地址（CODEK_HOST 可显式覆盖）
 *  - CORS 使用 Origin 白名单，不再返回 *
 *  - 可选 CODEK_AUTH_TOKEN：Electron 启动时注入，HTTP 走 X-CodeK-Token，WebSocket 走 ?token=
 */
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { WebSocketServer } from 'ws'
import { cleanupAllWatchers } from './watcher.js'
import { handleDiscover } from './routes/discover.js'
import { handleGetLog, validateRepoPath } from './routes/repo.js'
import { setupWebSocket } from './ws-handler.js'
import { deleteCache, clearAllCache, getCacheStats } from './services/cache.js'
import { getRecentLogs, createTaggedLogger } from './lib/logger.js'
import { generateRepoId } from '../shared/kline-core.js'

const logger = createTaggedLogger('Server')

const PORT = Number(process.env.PORT) || 3001
const HOST = process.env.CODEK_HOST || '127.0.0.1'
const AUTH_TOKEN = process.env.CODEK_AUTH_TOKEN || ''
const MAX_WS_PAYLOAD = 5 * 1024 * 1024

/** 允许的浏览器来源：Vite 开发服务器 + Electron 的 file://（Origin 为 file:// 或 null） */
const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'file://',
  'null',
]

const ALLOWED_ORIGINS = new Set([
  ...DEFAULT_ALLOWED_ORIGINS,
  ...(process.env.CODEK_ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean),
])

function isOriginAllowed(origin) {
  // 非浏览器客户端（curl / Electron 主进程健康检查）不携带 Origin
  return !origin || ALLOWED_ORIGINS.has(origin)
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * 写入 CORS 响应头；不允许的 Origin 直接拒绝
 * @returns {boolean} 是否允许继续处理
 */
function applyCors(req, res) {
  const origin = req.headers.origin
  if (!isOriginAllowed(origin)) return false

  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CodeK-Token')
  res.setHeader('Access-Control-Max-Age', '600')
  return true
}

function isAuthorized(req) {
  if (!AUTH_TOKEN) return true
  return req.headers['x-codek-token'] === AUTH_TOKEN
}

// 创建 HTTP 服务器
const server = createServer(async (req, res) => {
  try {
    if (!applyCors(req, res)) {
      if (req.method === 'OPTIONS') return res.writeHead(403).end()
      return sendJson(res, 403, { error: 'Origin not allowed' })
    }

    if (req.method === 'OPTIONS') return res.writeHead(204).end()

    const url = new URL(req.url || '/', `http://${req.headers.host}`)

    // 健康检查不要求 token，便于 Electron 主进程探测启动状态
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        uptime: Math.round(process.uptime()),
        auth: Boolean(AUTH_TOKEN),
      })
    }

    if (!isAuthorized(req)) {
      return sendJson(res, 401, { error: 'Unauthorized' })
    }

    // /api/logs — 运行时日志查询（仅回环地址；远程需已通过 token 校验）
    if (req.method === 'GET' && url.pathname === '/api/logs') {
      const remote = req.socket.remoteAddress || ''
      const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
      if (!isLoopback && !AUTH_TOKEN) {
        return sendJson(res, 403, { error: 'Forbidden' })
      }

      const rawLimit = url.searchParams.get('limit')
      const parsedLimit = Number.parseInt(rawLimit ?? '', 10)
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(Math.max(parsedLimit, 1), 500)
        : 200

      return sendJson(res, 200, { logs: getRecentLogs(limit) })
    }

    // /api/discover — 不需要 path 参数
    if (req.method === 'GET' && url.pathname === '/api/discover') {
      return await handleDiscover(req, res)
    }

    // /api/cache/stats — 缓存统计
    if (req.method === 'GET' && url.pathname === '/api/cache/stats') {
      return sendJson(res, 200, await getCacheStats())
    }

    // DELETE /api/cache — 清除缓存
    if (req.method === 'DELETE' && url.pathname === '/api/cache') {
      const targetPath = url.searchParams.get('path')
      if (targetPath) {
        if (targetPath.includes('\0')) return sendJson(res, 400, { error: '无效路径' })
        const repoId = generateRepoId(resolve(targetPath))
        const deleted = await deleteCache(repoId)
        return sendJson(res, 200, { deleted })
      }
      const count = await clearAllCache()
      return sendJson(res, 200, { cleared: count })
    }

    if (req.method === 'GET' && (url.pathname === '/api/repos' || url.pathname === '/api/log')) {
      const repoPath = validateRepoPath(url.searchParams.get('path'))
      if (!repoPath) {
        return sendJson(res, 400, { error: '不是有效的 Git 仓库或路径不合法' })
      }
      return await handleGetLog(req, res, repoPath)
    }

    sendJson(res, 404, { error: 'Not found' })
  } catch (err) {
    logger.error('api error', { error: err.message })
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message })
    } else {
      res.end()
    }
  }
})

// 创建 WebSocket 服务器（限制单帧大小，Origin/Token 在 ws-handler 内校验）
const wss = new WebSocketServer({ server, maxPayload: MAX_WS_PAYLOAD })
setupWebSocket(wss, { authToken: AUTH_TOKEN, isOriginAllowed })

// 启动服务器（默认仅回环，避免局域网暴露本地仓库数据）
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
if (!LOOPBACK_HOSTS.has(HOST) && !AUTH_TOKEN) {
  logger.warn('当前监听非回环地址且未设置 CODEK_AUTH_TOKEN，本地仓库数据可能被局域网访问')
}

server.on('error', (err) => {
  logger.error('启动失败', { error: err.message })
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  logger.info('API 服务器已启动', { url: `http://${HOST}:${PORT}` })
  logger.info('WebSocket 服务器已启动', { url: `ws://${HOST}:${PORT}` })
  logger.info('security', {
    bind: HOST,
    auth: AUTH_TOKEN ? 'token' : 'off',
    corsOrigins: ALLOWED_ORIGINS.size,
  })
})

// 进程退出时清理
process.on('SIGINT', () => {
  logger.info('shutting down')
  cleanupAllWatchers()
  process.exit(0)
})

process.on('SIGTERM', () => {
  cleanupAllWatchers()
  process.exit(0)
})
