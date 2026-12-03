import { describe, expect, it } from 'vitest'
import { computeMarketIndex } from './useMarketIndex'
import type { CandleData, FileStock } from '../lib/types'

function candle(partial: Partial<CandleData> & Pick<CandleData, 'time' | 'open' | 'close' | 'commitHash'>): CandleData {
  return {
    high: Math.max(partial.open, partial.close),
    low: Math.min(partial.open, partial.close),
    volume: 1,
    additions: 0,
    deletions: 0,
    commitMessage: 'msg',
    author: 'tester',
    ...partial,
  } as CandleData
}

function stock(path: string, candles: CandleData[]): FileStock {
  const last = candles[candles.length - 1]
  return {
    path,
    ticker: path.toUpperCase(),
    candles,
    currentLines: last.close,
    status: 'active',
    firstCommit: { oid: candles[0].commitHash, message: 'msg', author: 'tester', timestamp: candles[0].time },
    lastCommit: { oid: last.commitHash, message: 'msg', author: 'tester', timestamp: last.time },
    totalAdditions: 0,
    totalDeletions: 0,
    changePercent: 0,
    repoId: 'repo',
  }
}

describe('computeMarketIndex', () => {
  it('同秒的多个 commit 不会被合并，且指数时间严格递增', () => {
    const a = stock('a.ts', [
      candle({ time: 100, open: 0, close: 10, commitHash: 'aaaaaaaa' }),
      candle({ time: 100, open: 10, close: 20, commitHash: 'bbbbbbbb' }),
    ])
    const b = stock('b.ts', [
      candle({ time: 100, open: 0, close: 5, commitHash: 'aaaaaaaa' }),
    ])

    const result = computeMarketIndex([a, b])

    expect(result.indexCandles.length).toBe(2)
    expect(result.marketStats.totalCommits).toBe(2)
    expect(new Set(result.indexCandles.map(c => c.time)).size).toBe(2)
    expect(result.indexCandles[0].close).toBe(1000)
    expect(result.indexCandles[1].close).toBeCloseTo((25 / 15) * 1000, 5)
  })

  it('空仓库返回稳定的空结果', () => {
    const result = computeMarketIndex([])
    expect(result.indexCandles).toEqual([])
    expect(result.currentIndex).toBe(1000)
    expect(result.marketStats.totalCommits).toBe(0)
  })
})
