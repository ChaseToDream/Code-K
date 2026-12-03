import { parseGitRepo as coreParseGitRepo, WebFsAdapter, FakeStats, resolveHeadOid } from './git-core'
import type { ParseGitRepoResult } from './git-core'
import type { CommitDiff, ParseProgress } from './types'

type ProgressCallback = (progress: ParseProgress) => void
type CommitsCallback = (commits: CommitDiff[]) => void

export { WebFsAdapter, FakeStats }

export async function parseGitRepo(
  dirHandle: FileSystemDirectoryHandle,
  onProgress?: ProgressCallback,
  maxCommits = 300,
  resultCommits?: CommitDiff[],
  onPartialCommit?: CommitsCallback
): Promise<ParseGitRepoResult> {
  return coreParseGitRepo({
    dirHandle,
    onProgress,
    maxCommits,
    resultCommits,
    onPartialCommit,
    logPrefix: 'git-worker',
    includeStartTime: true,
    checkEmptyCommits: true
  })
}

self.onmessage = async (e: MessageEvent) => {
  const { type, dirHandle, maxCommits } = e.data

  if (type === 'parse') {
    try {
      // 解析开始前记录 HEAD：若解析过程中产生了新提交，缓存会因 HEAD 不匹配而自动失效
      let headOid: string | null = null
      try {
        headOid = (await resolveHeadOid(new WebFsAdapter(dirHandle))).toLowerCase()
      } catch {
        headOid = null
      }

      const { commits, baselineLines } = await parseGitRepo(
        dirHandle,
        (progress) => {
          self.postMessage({ type: 'progress', progress })
        },
        maxCommits || 300,
        undefined,
        (partialCommits) => {
          self.postMessage({ type: 'partial', commits: partialCommits })
        }
      )

      // 回传解析前记录的 HEAD 与窗口基线，写入缓存后下次打开可比对，避免展示过期数据
      self.postMessage({ type: 'complete', commits, headOid, baselineLines })
    } catch (error) {
      self.postMessage({ type: 'error', error: (error as Error).message })
    }
  }
}
