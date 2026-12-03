/**
 * K 线核心逻辑 — 前后端共享的唯一实现。
 * 浏览器、Web Worker 与 Node 后端都从这里导入，避免多份副本漂移。
 */

/**
 * 生成仓库 ID
 * 前后端统一使用完整 base64 编码（截断会导致同前缀路径碰撞）
 * @param {string} repoPath
 * @returns {string}
 */
export function generateRepoId(repoPath) {
  const encoder = new TextEncoder()
  const data = encoder.encode(repoPath)
  let binary = ''
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i])
  }
  if (typeof btoa === 'function') return btoa(binary)
  return Buffer.from(binary, 'binary').toString('base64')
}

/**
 * 根据文件路径生成股票代码
 * 例: "src/components/Layout.tsx" → "LAYOUT.TSX"
 * @param {string} path
 * @returns {string}
 */
export function generateTicker(path) {
  const parts = path.split('/')
  const filename = parts[parts.length - 1]
  const name = filename.replace(/\.[^.]+$/, '').toUpperCase()
  const ext = filename.includes('.') ? filename.split('.').pop().toUpperCase() : ''
  const shortName = name.slice(0, 6)
  return ext ? `${shortName}.${ext.slice(0, 3)}` : shortName
}

/**
 * 创建一根 K 线蜡烛
 *
 * 影线语义：
 * - high = open + additions（先加后删时的峰值）
 * - low  = max(0, open − deletions)（先删后加时的谷底）
 * 不变量：high ≥ max(open, close) ≥ min(open, close) ≥ low ≥ 0
 *
 * @param {{ oid: string, message: string, author: string, timestamp: number }} commit
 * @param {{ additions: number, deletions: number, oldContent?: string, newContent?: string }|undefined} fileChange
 * @param {number} open
 * @param {number} close
 */
export function createCandle(commit, fileChange, open, close) {
  const additions = fileChange?.additions ?? 0
  const deletions = fileChange?.deletions ?? 0

  const peak = open + additions
  const trough = Math.max(0, open - deletions)
  const high = Math.max(peak, open, close)
  const low = Math.min(trough, open, close)

  const candle = {
    time: commit.timestamp,
    open,
    high,
    low,
    close,
    volume: additions + deletions,
    additions,
    deletions,
    commitMessage: commit.message,
    commitHash: commit.oid.slice(0, 8),
    author: commit.author,
  }

  if (fileChange?.oldContent !== undefined) candle.oldContent = fileChange.oldContent
  if (fileChange?.newContent !== undefined) candle.newContent = fileChange.newContent

  return candle
}

/**
 * 统计文本行数，与 `git grep -c` / `wc -l` 的语义一致：
 * - 空文本 0 行
 * - 以换行结尾的文本按换行数计
 * - 不以换行结尾的最后一行也计 1 行
 * @param {string} text
 * @returns {number}
 */
export function countTextLines(text) {
  if (text.length === 0) return 0
  let newlines = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) newlines++
  }
  return newlines + (text.endsWith('\n') ? 0 : 1)
}

/**
 * 根据最后一根蜡烛计算涨跌幅
 * @param {{ open: number, close: number }} lastCandle
 * @returns {number}
 */
export function calcChangePercent(lastCandle) {
  return lastCandle.open > 0
    ? ((lastCandle.close - lastCandle.open) / lastCandle.open) * 100
    : lastCandle.close > 0 ? 100 : 0
}
