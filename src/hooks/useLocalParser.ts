import { useCallback } from 'react'
import { useAppContext } from './useAppContext'
import { buildFileStocks, normalizeStocksCandles } from '../lib/kline-data'
import { generateRepoId } from '../lib/kline-core'
import { getCachedRepo, setCachedRepo, deleteCachedRepo, CACHE_SCHEMA_VERSION } from '../lib/cache'
import type { CommitDiff, ParseProgress } from '../lib/types'

/** 本地解析范围，与 Worker 默认值保持一致 */
const LOCAL_MAX_COMMITS = 300

/**
 * 本地解析运行时（模块级单例）。
 *
 * Home 与 useRepo 会各自调用 useLocalParser()，如果 Worker / 目录句柄放在 hook 内部 ref，
 * 不同组件实例互相不可见，会导致 Market 的刷新/停止对本地仓库失效。
 */
const workers = new Map<string, Worker>()
const dirHandles = new Map<string, FileSystemDirectoryHandle>()

/** git-core 产出的 ETA 单位为毫秒，统一转换为秒（与后端协议一致） */
function normalizeProgress(progress: ParseProgress): ParseProgress {
  if (progress.estimatedTimeRemaining === undefined) return progress
  return {
    ...progress,
    estimatedTimeRemaining: Math.max(0, Math.round(progress.estimatedTimeRemaining / 1000)),
  }
}

/** 写入 IndexedDB 前剥离每个 commit 每个 file 的全文内容，防止大仓库超配额 */
function stripContentsForCache(commits: CommitDiff[]): CommitDiff[] {
  return commits.map(diff => ({
    ...diff,
    files: diff.files.map(file => {
      const stripped = { ...file }
      delete stripped.oldContent
      delete stripped.newContent
      return stripped
    }),
  }))
}

/** 读取 .git 下的文件，支持 `refs/heads/main` 这类多级路径 */
async function readGitFile(
  gitDir: FileSystemDirectoryHandle,
  path: string,
): Promise<string> {
  const parts = path.split('/').filter(Boolean)
  let dir = gitDir
  for (let i = 0; i < parts.length - 1; i++) {
    dir = await dir.getDirectoryHandle(parts[i])
  }
  const file = await (await dir.getFileHandle(parts[parts.length - 1])).getFile()
  return file.text()
}

/**
 * 读取当前 HEAD（仅走 File System Access API，避免把 git-core 打进主 bundle）。
 * 支持 ref 文件与 packed-refs；无法解析时返回 null，调用方应视为缓存不可用。
 */
async function readHeadOid(dirHandle: FileSystemDirectoryHandle): Promise<string | null> {
  try {
    const gitDir = await dirHandle.getDirectoryHandle('.git')
    const head = (await readGitFile(gitDir, 'HEAD')).trim()

    if (/^[0-9a-f]{40}$/i.test(head)) return head.toLowerCase()
    if (!head.startsWith('ref: ')) return null

    const refPath = head.slice(5).trim()
    if (!refPath) return null

    try {
      const oid = (await readGitFile(gitDir, refPath)).trim()
      return /^[0-9a-f]{40}$/i.test(oid) ? oid.toLowerCase() : null
    } catch {
      // packed-refs 兜底
    }

    try {
      const packedFile = await (await gitDir.getFileHandle('packed-refs')).getFile()
      const packed = await packedFile.text()
      for (const line of packed.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const [oid, ref] = trimmed.split(' ')
        if (ref === refPath && /^[0-9a-f]{40}$/i.test(oid)) return oid.toLowerCase()
      }
    } catch {
      // 没有 packed-refs
    }

    return null
  } catch {
    return null
  }
}

export function useLocalParser() {
  const { dispatch } = useAppContext()

  /**
   * 核心：用 Worker 解析本地仓库（跳过缓存，强制重新解析）
   * 被首次解析与刷新复用；同一 repoId 重复调用时终止旧 Worker 重开
   */
  const runWorkerParse = useCallback(async (dirHandle: FileSystemDirectoryHandle) => {
    const repoName = dirHandle.name
    const repoId = generateRepoId(repoName)

    // 终止该仓库之前的 Worker（可能来自另一个 hook 实例）
    workers.get(repoId)?.terminate()

    // 创建新的 Worker
    const worker = new Worker(
      new URL('../lib/git-worker.ts', import.meta.url),
      { type: 'module' }
    )
    workers.set(repoId, worker)

    const allCommits: CommitDiff[] = []

    const releaseWorker = () => {
      // 仅清理自己，避免误删同仓库重开的新 Worker
      if (workers.get(repoId) === worker) {
        workers.delete(repoId)
      }
    }

    worker.onmessage = async (e: MessageEvent) => {
      // 已被同仓库的新 Worker 替换时，忽略遗留消息，避免旧任务把状态改回 ready
      if (workers.get(repoId) !== worker) return

      const { type, progress, commits, error, headOid, baselineLines } = e.data

      switch (type) {
        case 'progress':
          dispatch({
            type: 'UPDATE_REPO_PROGRESS',
            repoId,
            progress: normalizeProgress(progress as ParseProgress),
          })
          break

        case 'partial':
          if (commits && commits.length > 0) {
            allCommits.length = 0
            allCommits.push(...commits)
            // Worker 输出的 commits 是逆序（新->旧），需要反转
            const stocks = buildFileStocks([...allCommits].reverse(), repoId)
            dispatch({
              type: 'UPDATE_REPO_STOCKS',
              repoId,
              stocks,
            })
          }
          break

        case 'complete':
          if (commits && commits.length > 0) {
            allCommits.length = 0
            allCommits.push(...commits)
            // Worker 输出的 commits 是逆序（新->旧），需要反转
            const finalStocks = buildFileStocks(
              [...allCommits].reverse(),
              repoId,
              baselineLines as Record<string, number> | undefined,
            )
            dispatch({
              type: 'UPDATE_REPO_STOCKS',
              repoId,
              stocks: finalStocks,
            })

            // 缓存解析结果（失败不影响主流程）
            // commits 写入前剥离 oldContent/newContent 全文；candle 上的内容保留在内存不剥离
            try {
              await setCachedRepo({
                id: repoId,
                name: repoName,
                path: repoName,
                stocks: finalStocks,
                commits: stripContentsForCache(allCommits),
                timestamp: Date.now(),
                commitCount: allCommits.length,
                headOid: typeof headOid === 'string' ? headOid : undefined,
                maxCommits: LOCAL_MAX_COMMITS,
                schemaVersion: CACHE_SCHEMA_VERSION,
              })
              console.log('[Cache] Saved to cache:', repoName)
            } catch (cacheErr) {
              console.warn('[Cache] 缓存保存失败:', (cacheErr as Error)?.message)
            }

            // 等待缓存写入期间可能已被新任务替换，避免旧任务把状态改回 ready
            if (workers.get(repoId) !== worker) return
          }
          dispatch({
            type: 'SET_REPO_STATUS',
            repoId,
            status: 'ready',
          })
          releaseWorker()
          worker.terminate()
          break

        case 'error':
          dispatch({
            type: 'SET_REPO_STATUS',
            repoId,
            status: 'error',
            error: error || '解析失败',
          })
          releaseWorker()
          worker.terminate()
          break
      }
    }

    worker.onerror = () => {
      dispatch({
        type: 'SET_REPO_STATUS',
        repoId,
        status: 'error',
        error: 'Worker 错误',
      })
      releaseWorker()
      worker.terminate()
    }

    // 发送解析任务到 Worker
    worker.postMessage({
      type: 'parse',
      dirHandle,
      maxCommits: LOCAL_MAX_COMMITS,
    })
  }, [dispatch])

  const parseLocalRepo = useCallback(async (dirHandle: FileSystemDirectoryHandle) => {
    const repoName = dirHandle.name
    const repoId = generateRepoId(repoName)
    dirHandles.set(repoId, dirHandle)

    // 创建仓库记录 —— 标记为本地解析模式，保存 dirHandle 供刷新复用
    dispatch({
      type: 'ADD_REPO',
      repo: {
        id: repoId,
        path: repoName,
        name: repoName,
        status: 'parsing',
        stocks: [],
        parseMode: 'local',
        dirHandle,
      },
    })

    // 尝试从缓存加载，缓存异常时静默跳过
    let cached: Awaited<ReturnType<typeof getCachedRepo>> | null
    try {
      cached = await getCachedRepo(repoId)
    } catch (cacheErr) {
      console.warn('[Cache] 缓存读取失败，跳过缓存:', (cacheErr as Error)?.message)
      cached = null
    }

    if (cached && cached.stocks.length > 0) {
      // HEAD 与解析范围都匹配才复用；否则视为过期缓存并删除
      const currentHead = await readHeadOid(dirHandle)
      const cacheFresh = !!currentHead
        && cached.headOid === currentHead
        && cached.maxCommits === LOCAL_MAX_COMMITS

      if (cacheFresh) {
        console.log('[Cache] Loading from cache:', repoName)
        dispatch({
          type: 'UPDATE_REPO_STOCKS',
          repoId,
          // 旧缓存的 candle 可能缺 additions/deletions，兜底为 0
          stocks: normalizeStocksCandles(cached.stocks),
        })
        dispatch({
          type: 'SET_REPO_STATUS',
          repoId,
          status: 'ready',
        })
        return
      }

      console.log('[Cache] Stale local cache for', repoName, ', will re-parse')
      try {
        await deleteCachedRepo(repoId)
      } catch {
        // 删除失败不影响重新解析
      }
    }

    // 缓存未命中或已过期，启动 Worker 解析
    await runWorkerParse(dirHandle)
  }, [dispatch, runWorkerParse])

  /**
   * 刷新本地解析的仓库：清除该仓库缓存后用 Worker 重新解析（repoId 保持稳定）
   * @returns true 表示该仓库是本地模式且已触发刷新；false 表示未命中本地句柄
   */
  const refreshLocalRepo = useCallback(async (repoId: string): Promise<boolean> => {
    const dirHandle = dirHandles.get(repoId)
    if (!dirHandle) {
      return false
    }

    // 清除该仓库的缓存，确保重新解析而非命中旧缓存
    try {
      await deleteCachedRepo(repoId)
    } catch {
      // 缓存删除失败不影响刷新
    }

    dispatch({ type: 'SET_REPO_STATUS', repoId, status: 'parsing' })
    await runWorkerParse(dirHandle)
    return true
  }, [dispatch, runWorkerParse])

  /**
   * 停止指定本地仓库的解析：终止其 Worker 并清理句柄（无对应记录时为 no-op）
   */
  const stopLocalParse = useCallback((repoId: string) => {
    const worker = workers.get(repoId)
    if (worker) {
      worker.terminate()
      workers.delete(repoId)
    }
    dirHandles.delete(repoId)
  }, [])

  return {
    parseLocalRepo,
    refreshLocalRepo,
    stopLocalParse,
  }
}
