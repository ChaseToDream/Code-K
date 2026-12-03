/**
 * 后端地址与鉴权辅助。
 *
 * 浏览器开发模式：使用相对路径 /api，由 Vite 代理到 3001。
 * Electron 模式：主进程分配动态端口与随机 token，经 preload 暴露，直连 127.0.0.1。
 */
interface ElectronBackendBridge {
  backendPort?: number
  backendToken?: string
}

function getBridge(): ElectronBackendBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { electron?: ElectronBackendBridge }).electron
}

export function getBackendToken(): string {
  return getBridge()?.backendToken || ''
}

/** HTTP 基址：Electron 下为 http://127.0.0.1:<port>，浏览器下为空（相对路径） */
export function getBackendHttpBase(): string {
  const port = getBridge()?.backendPort
  return typeof port === 'number' && port > 0 ? `http://127.0.0.1:${port}` : ''
}

/** WebSocket 地址：Electron 下使用动态端口与 token；浏览器开发模式沿用当前 hostname + 3001 */
export function getBackendWsUrl(): string {
  const bridge = getBridge()
  const token = bridge?.backendToken
  const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : ''

  if (typeof bridge?.backendPort === 'number' && bridge.backendPort > 0) {
    return `ws://127.0.0.1:${bridge.backendPort}${tokenQuery}`
  }

  // 后端默认只监听 127.0.0.1；固定用 IPv4 回环，避免 localhost 解析到 ::1 时连不上
  return `ws://127.0.0.1:3001${tokenQuery}`
}

/**
 * 带鉴权头的 fetch。
 * @param path 以 / 开头的 API 路径
 */
export function backendFetch(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers)
  const token = getBackendToken()
  if (token) headers.set('X-CodeK-Token', token)

  return fetch(`${getBackendHttpBase()}${path}`, {
    ...init,
    headers,
  })
}
