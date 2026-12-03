/**
 * 解析器集成测试 — 使用临时真实 Git 仓库验证窗口基线与行数语义
 */
import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { getBaselineLineCounts, getCommitsWithDiff, buildFileStocks } from './parser.js'

const repoPath = mkdtempSync(join(tmpdir(), 'codek-baseline-'))

function git(...args) {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' })
}

function commitAll(message) {
  git('add', '-A')
  git('commit', '-qm', message)
}

git('init', '-q', '-b', 'main')
git('config', 'user.email', 'test@example.com')
git('config', 'user.name', 'Tester')

// c1: a=2 行
writeFileSync(join(repoPath, 'a.txt'), 'a1\na2\n')
commitAll('c1')
// c2: a=4 行
writeFileSync(join(repoPath, 'a.txt'), 'a1\na2\na3\na4\n')
commitAll('c2')
// c3: a=6 行
writeFileSync(join(repoPath, 'a.txt'), 'a1\na2\na3\na4\na5\na6\n')
commitAll('c3')
// c4: 新增 b=10 行
writeFileSync(join(repoPath, 'b.txt'), Array.from({ length: 10 }, (_, i) => `b${i}`).join('\n') + '\n')
commitAll('c4')

afterAll(() => {
  rmSync(repoPath, { recursive: true, force: true })
})

describe('窗口基线（真实 Git 仓库）', () => {
  it('取最老窗口 commit 的父提交行数作为基线', async () => {
    const commits = await getCommitsWithDiff(repoPath, 2)
    expect(commits.length).toBe(2)

    const baseline = await getBaselineLineCounts(repoPath, commits[0].commit.oid)
    expect(baseline['a.txt']).toBe(4)
    expect(baseline['b.txt']).toBeUndefined()
  })

  it('构建结果中的当前行数是绝对行数，而不是窗口内净变化', async () => {
    const commits = await getCommitsWithDiff(repoPath, 2)
    const baseline = await getBaselineLineCounts(repoPath, commits[0].commit.oid)
    const stocks = buildFileStocks(commits, 'test-repo', baseline)

    const a = stocks.find(s => s.path === 'a.txt')
    const b = stocks.find(s => s.path === 'b.txt')

    expect(a.currentLines).toBe(6)
    expect(a.candles[0].open).toBe(4)
    expect(a.candles[0].close).toBe(6)
    expect(a.status).toBe('active')

    expect(b.currentLines).toBe(10)
    expect(b.candles[0].open).toBe(0)
    expect(b.candles[0].close).toBe(10)
    expect(b.status).toBe('ipo')
  })

  it('根提交没有父提交时基线为空', async () => {
    const allCommits = await getCommitsWithDiff(repoPath, 100)
    const baseline = await getBaselineLineCounts(repoPath, allCommits[0].commit.oid)
    expect(baseline).toEqual({})
  })
})
