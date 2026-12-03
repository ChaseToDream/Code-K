/**
 * 仓库扫描器 — 异步发现本地 Git 仓库
 *
 * 设计目标：
 *  - 使用 fs/promises.opendir 流式读取目录，避免 readdirSync 在大目录上阻塞事件循环
 *  - 跳过 node_modules / Library / AppData 等重量级目录
 *  - 限制递归深度、仓库数、目录条目数与总耗时，保证单次扫描有确定上界
 *
 * 结果缓存（TTL）与并发请求合并由路由层负责。
 */
import { opendir } from 'node:fs/promises'
import { basename, join } from 'node:path'

/** 永不进入的重量级目录（隐藏目录由 startsWith('.') 统一跳过） */
const SKIP_DIRS = new Set([
  'node_modules',
  'bower_components',
  'jspm_packages',
  '__pycache__',
  'venv',
  'env',
  'Library',
  'AppData',
  'Applications',
  'Caches',
  'Containers',
  'groupcontainers',
  'Windows',
  'System',
  'System32',
  'Program Files',
  'Program Files (x86)',
  '$Recycle.Bin',
])

const DEFAULT_OPTIONS = {
  /** 从根目录算起的最大扫描深度（0 = 只看根目录本身） */
  maxDepth: 2,
  /** 最多返回的仓库数 */
  maxRepos: 500,
  /** 单个扫描根最多读取的目录条目数 */
  maxEntries: 8000,
  /** 单个扫描根的时间预算（毫秒） */
  timeBudgetMs: 3000,
  /** 同时打开的目录数 */
  concurrency: 8,
}

/**
 * 异步递归扫描目录下的 Git 仓库
 *
 * @param {string} rootDir 扫描根目录
 * @param {Partial<typeof DEFAULT_OPTIONS>} [options]
 * @returns {Promise<Array<{ path: string, name: string }>>}
 */
export async function findReposAsync(rootDir, options = {}) {
  const { maxDepth, maxRepos, maxEntries, timeBudgetMs, concurrency } = {
    ...DEFAULT_OPTIONS,
    ...options,
  }

  const startedAt = Date.now()
  const repos = []
  let entriesSeen = 0

  const reachedLimit = () => (
    repos.length >= maxRepos
    || entriesSeen >= maxEntries
    || Date.now() - startedAt > timeBudgetMs
  )

  // 待扫描目录队列（BFS）：根目录 + 各层子目录
  let queue = [{ dir: rootDir, depth: 0 }]

  while (queue.length > 0 && !reachedLimit()) {
    const batch = queue.splice(0, concurrency)

    const scanned = await Promise.all(batch.map(async ({ dir, depth }) => {
      if (reachedLimit()) return null

      let isRepo = false
      const subdirs = []

      try {
        const handle = await opendir(dir)
        for await (const entry of handle) {
          entriesSeen++

          if (entry.name === '.git') {
            // .git 可能是目录（普通仓库）或文件（worktree / submodule）
            isRepo = true
          } else if (
            entry.isDirectory()
            && depth < maxDepth
            && !entry.name.startsWith('.')
            && !SKIP_DIRS.has(entry.name)
          ) {
            subdirs.push(join(dir, entry.name))
          }

          if (reachedLimit()) break
        }
      } catch {
        // 权限不足 / 目录消失：跳过
        return null
      }

      return { dir, depth, isRepo, subdirs }
    }))

    for (const result of scanned) {
      if (!result) continue

      if (result.isRepo) {
        if (repos.length >= maxRepos) break
        repos.push({ path: result.dir, name: basename(result.dir) || result.dir })
        continue
      }

      // 仓库内部不再向下扫描，避免把嵌套目录里的 .git 当作独立仓库
      for (const subdir of result.subdirs) {
        queue.push({ dir: subdir, depth: result.depth + 1 })
      }
    }
  }

  return repos
}
