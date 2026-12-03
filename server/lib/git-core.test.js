/**
 * 本地解析器集成测试 — 用 Node fs 模拟 FileSystemDirectoryHandle，
 * 验证 packfile 回退（isomorphic-git）、行数语义与窗口基线。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseGitRepo } from '../../src/lib/git-core.ts'

function notFound(path) {
  const error = new Error(`ENOENT: ${path}`)
  error.name = 'NotFoundError'
  return error
}

class NodeFileHandle {
  constructor(path) {
    this.path = path
    this.kind = 'file'
    this.name = basename(path)
  }

  async getFile() {
    const data = readFileSync(this.path)
    return {
      size: data.length,
      lastModified: statSync(this.path).mtimeMs,
      text: async () => data.toString('utf8'),
      arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    }
  }
}

class NodeDirHandle {
  constructor(path) {
    this.path = path
    this.kind = 'directory'
    this.name = basename(path)
  }

  async getDirectoryHandle(name) {
    const path = join(this.path, name)
    if (!existsSync(path) || !statSync(path).isDirectory()) throw notFound(path)
    return new NodeDirHandle(path)
  }

  async getFileHandle(name) {
    const path = join(this.path, name)
    if (!existsSync(path) || !statSync(path).isFile()) throw notFound(path)
    return new NodeFileHandle(path)
  }

  async *entries() {
    for (const name of readdirSync(this.path)) {
      const path = join(this.path, name)
      yield [name, statSync(path).isDirectory() ? new NodeDirHandle(path) : new NodeFileHandle(path)]
    }
  }
}

const repoPath = mkdtempSync(join(tmpdir(), 'codek-local-'))

function git(...args) {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' })
}

function commitAll(message) {
  git('add', '-A')
  git('commit', '-qm', message)
}

beforeAll(() => {
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Tester')

  writeFileSync(join(repoPath, 'a.txt'), 'a1\na2\n')
  commitAll('c1')

  writeFileSync(join(repoPath, 'a.txt'), 'a1\na2\na3\na4\n')
  commitAll('c2')

  writeFileSync(join(repoPath, 'b.txt'), 'b1\nb2\nb3\n')
  commitAll('c3')

  // 将对象打包，确保本地解析走 isomorphic-git packfile 回退
  git('gc', '--aggressive', '--prune=now')
})

afterAll(() => {
  rmSync(repoPath, { recursive: true, force: true })
})

describe('本地 Git 解析（packfile）', () => {
  it('仓库对象已打包', () => {
    const packDir = join(repoPath, '.git', 'objects', 'pack')
    expect(readdirSync(packDir).some(name => name.endsWith('.pack'))).toBe(true)
  })

  it('能从 packfile 读取提交与文件变更', async () => {
    const { commits } = await parseGitRepo({
      dirHandle: /** @type {any} */ (new NodeDirHandle(repoPath)),
      maxCommits: 2,
      checkEmptyCommits: true,
      logPrefix: 'test',
    })

    expect(commits.length).toBe(2)
    const bChange = commits
      .flatMap(c => c.files)
      .find(f => f.path === 'b.txt')
    expect(bChange).toBeDefined()
    expect(bChange.additions).toBe(3)
    expect(bChange.deletions).toBe(0)

    const aChange = commits
      .flatMap(c => c.files)
      .find(f => f.path === 'a.txt')
    expect(aChange).toBeDefined()
    expect(aChange.additions).toBe(2)
  })

  it('返回窗口起点基线（最老窗口 commit 的父提交）', async () => {
    const { baselineLines } = await parseGitRepo({
      dirHandle: /** @type {any} */ (new NodeDirHandle(repoPath)),
      maxCommits: 2,
      checkEmptyCommits: true,
      logPrefix: 'test',
    })

    expect(baselineLines['a.txt']).toBe(2)
    expect(baselineLines['b.txt']).toBeUndefined()
  })
})
