import { useMemo } from 'react'
import type { FileStock } from '../lib/types'

export interface IndexCandle {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface MarketStats {
  upCount: number
  flatCount: number
  downCount: number
  totalCommits: number
  topAuthor: string
  avgVolumePerCommit: number
}

export interface SectorInfo {
  name: string
  totalLines: number
  avgChangePercent: number
  fileCount: number
}

export interface TopMover {
  path: string
  ticker: string
  changePercent: number
  currentLines: number
  volume: number
  commitMessage: string
}

export interface MarketIndexResult {
  indexCandles: IndexCandle[]
  currentIndex: number
  indexChange: number
  indexChangePercent: number
  marketStats: MarketStats
  sectors: SectorInfo[]
  topGainers: TopMover[]
  topLosers: TopMover[]
  topVolume: TopMover[]
}

const EMPTY_RESULT: MarketIndexResult = {
  indexCandles: [],
  currentIndex: 1000,
  indexChange: 0,
  indexChangePercent: 0,
  marketStats: {
    upCount: 0,
    flatCount: 0,
    downCount: 0,
    totalCommits: 0,
    topAuthor: '-',
    avgVolumePerCommit: 0,
  },
  sectors: [],
  topGainers: [],
  topLosers: [],
  topVolume: [],
}

/**
 * 根据文件路径提取扩展名作为板块名
 */
function getSectorName(path: string): string {
  const match = path.match(/\.([^.]+)$/)
  return match ? match[1].toUpperCase() : 'NO-EXT'
}

/**
 * 计算综合指数和市场统计数据（纯函数，便于测试）。
 *
 * 指数计算使用运行总和：每个 commit 只处理发生变化的文件，
 * 避免每次都对全部文件执行 reduce。
 */
export function computeMarketIndex(stocks: FileStock[]): MarketIndexResult {
  if (stocks.length === 0) return EMPTY_RESULT

  // ========== 1. 综合指数计算 ==========
  // 以 commitHash 为键，避免同一秒的多个 commit 被按 time 合并
  const commitMap = new Map<string, { time: number; totalVolume: number; files: Map<string, number> }>()

  for (const stock of stocks) {
    for (const candle of stock.candles) {
      const key = candle.commitHash || `t:${candle.time}`
      const entry = commitMap.get(key)
      if (entry) {
        entry.totalVolume += candle.volume
        entry.files.set(stock.path, candle.close)
      } else {
        const files = new Map<string, number>()
        files.set(stock.path, candle.close)
        commitMap.set(key, { time: candle.time, totalVolume: candle.volume, files })
      }
    }
  }

  // 按时间排序，并保证图表时间严格递增（同秒 commit 顺延 1 秒）
  const commitEntries = Array.from(commitMap.values()).sort((a, b) => a.time - b.time)
  let lastTime = -1
  for (const entry of commitEntries) {
    let time = entry.time
    if (time <= lastTime) time = lastTime + 1
    lastTime = time
    entry.time = time
  }

  const fileLines = new Map<string, number>()
  let totalLines = 0
  let baseTotalLines = 0
  let prevTotalLines = 0
  const indexCandles: IndexCandle[] = []

  for (const commitData of commitEntries) {
    // 运行总和：只累加变化文件的差值
    for (const [path, lines] of commitData.files) {
      const previous = fileLines.get(path) ?? 0
      totalLines += lines - previous
      fileLines.set(path, lines)
    }

    if (baseTotalLines === 0) {
      baseTotalLines = totalLines || 1 // 避免除零
    }

    const open = prevTotalLines || baseTotalLines
    const close = totalLines || baseTotalLines
    const pointOpen = 1000 * (open / baseTotalLines)
    const pointClose = 1000 * (close / baseTotalLines)

    indexCandles.push({
      time: commitData.time,
      open: pointOpen,
      high: Math.max(pointOpen, pointClose),
      low: Math.min(pointOpen, pointClose),
      close: pointClose,
      volume: commitData.totalVolume,
    })

    prevTotalLines = close
  }

  const currentIndex = indexCandles.length > 0 ? indexCandles[indexCandles.length - 1].close : 1000
  const prevIndex = indexCandles.length > 1 ? indexCandles[indexCandles.length - 2].close : currentIndex
  const indexChange = currentIndex - prevIndex
  const indexChangePercent = prevIndex > 0 ? (indexChange / prevIndex) * 100 : 0

  // ========== 2. 市场统计 ==========
  let upCount = 0
  let flatCount = 0
  let downCount = 0
  const authorCounts = new Map<string, number>()
  let totalVolume = 0

  for (const stock of stocks) {
    if (stock.changePercent > 0) upCount++
    else if (stock.changePercent === 0) flatCount++
    else downCount++

    for (const candle of stock.candles) {
      totalVolume += candle.volume
      if (candle.author) {
        authorCounts.set(candle.author, (authorCounts.get(candle.author) || 0) + 1)
      }
    }
  }

  let topAuthor = '-'
  let topAuthorCount = 0
  for (const [author, count] of authorCounts) {
    if (count > topAuthorCount) {
      topAuthorCount = count
      topAuthor = author
    }
  }

  const marketStats: MarketStats = {
    upCount,
    flatCount,
    downCount,
    totalCommits: commitMap.size,
    topAuthor,
    avgVolumePerCommit: commitMap.size > 0 ? Math.round(totalVolume / commitMap.size) : 0,
  }

  // ========== 3. 板块统计 ==========
  const sectorMap = new Map<string, { totalLines: number; totalChange: number; fileCount: number }>()

  for (const stock of stocks) {
    const sector = getSectorName(stock.path)
    const existing = sectorMap.get(sector)
    if (existing) {
      existing.totalLines += stock.currentLines
      existing.totalChange += stock.changePercent
      existing.fileCount += 1
    } else {
      sectorMap.set(sector, {
        totalLines: stock.currentLines,
        totalChange: stock.changePercent,
        fileCount: 1,
      })
    }
  }

  const sectors: SectorInfo[] = Array.from(sectorMap.entries())
    .map(([name, data]) => ({
      name,
      totalLines: data.totalLines,
      avgChangePercent: data.fileCount > 0 ? data.totalChange / data.fileCount : 0,
      fileCount: data.fileCount,
    }))
    .sort((a, b) => b.totalLines - a.totalLines)

  // ========== 4. 热门排行 ==========
  const activeStocks = stocks.filter(s => s.status !== 'delisted')

  const toMover = (s: FileStock): TopMover => ({
    path: s.path,
    ticker: s.ticker,
    changePercent: s.changePercent,
    currentLines: s.currentLines,
    volume: s.candles.length > 0 ? s.candles[s.candles.length - 1].volume : 0,
    commitMessage: s.candles.length > 0 ? s.candles[s.candles.length - 1].commitMessage : '',
  })

  const topGainers: TopMover[] = [...activeStocks]
    .sort((a, b) => b.changePercent - a.changePercent)
    .slice(0, 5)
    .map(toMover)

  const topLosers: TopMover[] = [...activeStocks]
    .sort((a, b) => a.changePercent - b.changePercent)
    .slice(0, 5)
    .map(toMover)

  const topVolume: TopMover[] = [...activeStocks]
    .sort((a, b) => {
      const volA = a.candles.length > 0 ? a.candles[a.candles.length - 1].volume : 0
      const volB = b.candles.length > 0 ? b.candles[b.candles.length - 1].volume : 0
      return volB - volA
    })
    .slice(0, 5)
    .map(toMover)

  return {
    indexCandles,
    currentIndex,
    indexChange,
    indexChangePercent,
    marketStats,
    sectors,
    topGainers,
    topLosers,
    topVolume,
  }
}

/**
 * 计算综合指数和市场统计数据（React Hook 包装）
 */
export function useMarketIndex(stocks: FileStock[]): MarketIndexResult {
  return useMemo(() => computeMarketIndex(stocks), [stocks])
}
