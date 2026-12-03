import type { FileStock } from './types'
import { buildFileStocks } from '../../shared/stock-builder.js'

/**
 * 全量构建文件股票数据。
 * 唯一实现位于 shared/stock-builder.js，前后端共用。
 */
export { buildFileStocks }
export { applyCommitsToStocks } from '../../shared/stock-builder.js'

// 别名，保持向后兼容
export const buildFileStocksFromCommits = buildFileStocks

/**
 * 兜底规范化：旧缓存（服务端磁盘缓存 / 旧版 IndexedDB）中的 candle 可能没有
 * additions/deletions 字段，统一补 0，避免下游计算出现 undefined/NaN。
 * 数据已完整时原样返回（不产生拷贝）。
 */
export function normalizeStocksCandles(stocks: FileStock[]): FileStock[] {
  let dirty = false
  for (const stock of stocks) {
    for (const candle of stock.candles) {
      if ((candle.additions as number | undefined) === undefined || (candle.deletions as number | undefined) === undefined) {
        dirty = true
        break
      }
    }
    if (dirty) break
  }
  if (!dirty) return stocks

  return stocks.map(stock => ({
    ...stock,
    candles: stock.candles.map(candle => ({
      ...candle,
      additions: (candle.additions as number | undefined) ?? 0,
      deletions: (candle.deletions as number | undefined) ?? 0,
    })),
  }))
}
