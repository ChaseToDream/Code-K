/**
 * 本地解析器 — 行数语义、二进制过滤与精确重命名测试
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

const repoPath = mkdtempSync(join(tmpdir(), 'codek-diff-'))

function git(...args) {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' })
}

beforeAll(() => {
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Tester')

  writeFileSync(join(repoPath, 'old.txt'), 'x\ny\nz\n')
  writeFileSync(join(repoPath, 'tail.txt'), 'no-newline')
  writeFileSync(join(repoPath, 'bin.dat'), Buffer.from([0, 1, 2, 3, 4]))
  git('add', '-A')
  git('commit', '-qm', 'c1')

  git('mv', 'old.txt', 'new.txt')
  git('commit', '-qm', 'rename')
})

afterAll(() => {
  rmSync(repoPath, { recursive: true, force: true })
})

describe('本地解析器 diff 语义', () => {
  it('精确重命名被识别为资产过户，二进制文件被跳过，行数与 git 一致', async () => {
    const { commits } = await parseGitRepo({
      dirHandle: /** @type {any} */ (new NodeDirHandle(repoPath)),
      maxCommits: 10,
      checkEmptyCommits: true,
      logPrefix: 'test-diff',
    })

    const files = commits.flatMap(c => c.files)

    const renamed = files.find(f => f.path === 'new.txt')
    expect(renamed).toBeDefined()
    expect(renamed.renamedFrom).toBe('old.txt')
    expect(renamed.additions).toBe(0)
    expect(renamed.deletions).toBe(0)

    expect(files.some(f => f.path === 'bin.dat')).toBe(false)

    const tail = files.find(f => f.path === 'tail.txt')
    expect(tail).toBeDefined()
    expect(tail.additions).toBe(1)
  })
})
