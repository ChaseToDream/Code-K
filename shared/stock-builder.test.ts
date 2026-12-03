import { describe, expect, it } from 'vitest'
import { buildFileStocks, applyCommitsToStocks } from './stock-builder.js'
import { countTextLines } from './kline-core.js'

type CommitLike = {
  commit: { oid: string; message: string; author: string; timestamp: number }
  files: Array<{ path: string; additions: number; deletions: number; renamedFrom?: string }>
}

function commit(oid: string, timestamp: number): CommitLike['commit'] {
  return { oid, message: `commit ${oid}`, author: 'tester', timestamp }
}

function file(path: string, additions: number, deletions: number, renamedFrom?: string) {
  return { path, additions, deletions, ...(renamedFrom ? { renamedFrom } : {}) }
}

const commits: CommitLike[] = [
  { commit: commit('aaaaaaaa', 1000), files: [file('src/A.ts', 10, 0), file('src/B.ts', 5, 0)] },
  { commit: commit('bbbbbbbb', 2000), files: [file('src/A.ts', 2, 0)] },
  { commit: commit('cccccccc', 3000), files: [file('src/B.ts', 0, 5), file('src/C.ts', 4, 0)] },
  { commit: commit('dddddddd', 4000), files: [file('src/B.ts', 3, 0)] },
  { commit: commit('eeeeeeee', 5000), files: [file('src/D.ts', 0, 0, 'src/A.ts')] },
]

/** 把股票列表转成按 path 索引的可比较快照（忽略顺序） */
function snapshot(stocks: ReturnType<typeof buildFileStocks>) {
  const map = new Map<string, unknown>()
  for (const stock of stocks) {
    map.set(stock.path, {
      path: stock.path,
      ticker: stock.ticker,
      currentLines: stock.currentLines,
      status: stock.status,
      totalAdditions: stock.totalAdditions,
      totalDeletions: stock.totalDeletions,
      changePercent: Number(stock.changePercent.toFixed(6)),
      firstCommit: stock.firstCommit,
      lastCommit: stock.lastCommit,
      candles: stock.candles.map(c => ({
        time: c.time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        additions: c.additions,
        deletions: c.deletions,
      })),
    })
  }
  return map
}

describe('buildFileStocks / applyCommitsToStocks 契约', () => {
  it('全量构建与“先构建前缀再增量合并”结果完全一致', () => {
    const full = buildFileStocks(commits, 'repo')
    let incremental = buildFileStocks(commits.slice(0, 1), 'repo')
    incremental = applyCommitsToStocks(incremental, commits.slice(1), 'repo')

    expect(snapshot(incremental)).toEqual(snapshot(full))
  })

  it('重命名会迁移旧股票历史，不产生重复股票', () => {
    const stocks = buildFileStocks(commits, 'repo')
    const paths = stocks.map(s => s.path)
    expect(paths).not.toContain('src/A.ts')
    expect(paths).toContain('src/D.ts')

    const d = stocks.find(s => s.path === 'src/D.ts')!
    // A: c1 建立 10 行、c2 +2、rename c5 → 3 根蜡烛
    expect(d.candles.length).toBe(3)
    expect(d.currentLines).toBe(12)
  })

  it('删除后重新创建会从 delisted 恢复为 active（非粘性退市）', () => {
    const stocks = buildFileStocks(commits, 'repo')
    const b = stocks.find(s => s.path === 'src/B.ts')!
    expect(b.currentLines).toBe(3)
    expect(b.status).toBe('active')
  })

  it('窗口起点基线会作为首根蜡烛的 open', () => {
    const stocks = buildFileStocks(commits.slice(0, 2), 'repo', { 'src/A.ts': 100, 'src/B.ts': 20 })
    const a = stocks.find(s => s.path === 'src/A.ts')!
    expect(a.candles[0].open).toBe(100)
    expect(a.candles[0].close).toBe(110)
    expect(a.candles[1].open).toBe(110)
    expect(a.candles[1].close).toBe(112)
    expect(a.currentLines).toBe(112)
    expect(a.status).toBe('active')

    const b = stocks.find(s => s.path === 'src/B.ts')!
    expect(b.candles[0].open).toBe(20)
    expect(b.currentLines).toBe(25)
  })

  it('增量合并与全量构建在带基线时结果一致', () => {
    const baseline = { 'src/A.ts': 100, 'src/B.ts': 20 }
    const firstBatch = commits.slice(0, 2)

    const full = buildFileStocks(firstBatch, 'repo', baseline)
    const incremental = applyCommitsToStocks([], firstBatch, 'repo', baseline)

    expect(snapshot(incremental)).toEqual(snapshot(full))
  })

  it('增量中首次出现的基线文件使用基线作为 open', () => {
    const c1: CommitLike[] = [
      { commit: commit('11111111', 1000), files: [file('src/A.ts', 10, 0)] },
    ]
    const c2: CommitLike[] = [
      { commit: commit('22222222', 2000), files: [file('src/B.ts', 5, 0)] },
    ]

    const prefix = buildFileStocks(c1, 'repo')
    const merged = applyCommitsToStocks(prefix, c2, 'repo', { 'src/B.ts': 20 })

    const b = merged.find(s => s.path === 'src/B.ts')!
    expect(b.candles[0].open).toBe(20)
    expect(b.candles[0].close).toBe(25)
    expect(b.currentLines).toBe(25)
    expect(b.status).toBe('active')
  })

  it('增量中的首次重命名也能继承基线旧路径', () => {
    const rename: CommitLike[] = [
      { commit: commit('33333333', 3000), files: [file('src/New.ts', 0, 0, 'src/Old.ts')] },
    ]
    const merged = applyCommitsToStocks([], rename, 'repo', { 'src/Old.ts': 42 })
    const renamed = merged.find(s => s.path === 'src/New.ts')!
    expect(renamed.candles[0].open).toBe(42)
    expect(renamed.currentLines).toBe(42)
    expect(renamed.status).toBe('active')
  })

  it('基线中的旧路径在首次重命名时也能被继承', () => {
    const renameOnly: CommitLike[] = [
      { commit: commit('11111111', 1000), files: [file('src/New.ts', 0, 0, 'src/Old.ts')] },
    ]
    const stocks = buildFileStocks(renameOnly, 'repo', { 'src/Old.ts': 42 })
    const renamed = stocks.find(s => s.path === 'src/New.ts')!
    expect(renamed.candles[0].open).toBe(42)
    expect(renamed.candles[0].close).toBe(42)
    expect(renamed.currentLines).toBe(42)
    expect(renamed.status).toBe('active')
  })
})

describe('countTextLines', () => {
  it('与 git / wc -l 的行数语义一致', () => {
    expect(countTextLines('')).toBe(0)
    expect(countTextLines('a')).toBe(1)
    expect(countTextLines('a\n')).toBe(1)
    expect(countTextLines('a\nb\n')).toBe(2)
    expect(countTextLines('\n')).toBe(1)
    expect(countTextLines('a\n\n')).toBe(2)
  })
})
