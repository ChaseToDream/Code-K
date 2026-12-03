/**
 * 仓库扫描器测试 — 验证深度限制、重目录跳过与数量上限
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { findReposAsync } from './scanner.js'

let root

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'codek-scanner-'))
  // 根目录下的仓库
  await mkdir(join(root, 'repo-a', '.git'), { recursive: true })
  // 深度 2（root/work/repo-b）内的仓库
  await mkdir(join(root, 'work', 'repo-b', '.git'), { recursive: true })
  // node_modules 内的仓库必须跳过
  await mkdir(join(root, 'node_modules', 'pkg', '.git'), { recursive: true })
  // 超过 maxDepth 的仓库
  await mkdir(join(root, 'deep', 'a', 'b', '.git'), { recursive: true })
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('findReposAsync', () => {
  it('finds repos within depth and skips heavy dirs', async () => {
    const repos = await findReposAsync(root)
    const names = repos.map(repo => repo.name)

    expect(names).toContain('repo-a')
    expect(names).toContain('repo-b')
    expect(names).not.toContain('pkg')
    expect(names).not.toContain('b')
  })

  it('stops at maxRepos', async () => {
    const repos = await findReposAsync(root, { maxRepos: 1 })
    expect(repos).toHaveLength(1)
  })

  it('returns an empty array for a missing root', async () => {
    const repos = await findReposAsync(join(root, 'does-not-exist'))
    expect(repos).toEqual([])
  })
})
