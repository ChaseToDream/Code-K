/**
 * Diff 路由 — 通过 WebSocket 获取文件内容差异
 *
 * 消息契约：
 *   请求: { type:'request_diff', repoPath, commitHash, filePath }
 *   响应: { type:'diff_detail', repoPath, commitHash, filePath,
 *           oldContent: string|null, newContent: string|null,
 *           additions: number, deletions: number,
 *           isBinary?: boolean, error?: string }
 *
 * commitHash 支持 8 位短 hash（git show <short>:<path> 可用）。
 * 内容字段为 null 表示"不存在"：文件新增时 oldContent 为 null，删除时 newContent 为 null。
 * 二进制文件无行数与内容可展示：isBinary=true，内容与增删行数均为 null/0。
 * 任何 git 失败都不抛出，统一回带 error 字段的 diff_detail，避免击穿 WebSocket 连接。
 */
import { runGit } from '../git-utils.js'
import { parseNumstatLine } from '../lib/numstat-parser.js'
import { validateRepoPathForWS } from '../ws-handler.js'

/** 单个文件在线对比上限（字节），超过时不读取全文，避免瞬时内存膨胀 */
const MAX_DIFF_FILE_BYTES = 2 * 1024 * 1024
const MAX_FILE_PATH_LENGTH = 4096
const DIFF_GIT_OPTIONS = { timeoutMs: 30_000, maxBuffer: 8 * 1024 * 1024 }

/**
 * 获取指定 revision 下文件的大小
 * @returns {Promise<number|null>} 字节数；文件不存在或无法读取时返回 null
 */
async function getBlobSize(repoPath, ref, filePath) {
  try {
    const output = await runGit(
      repoPath,
      ['cat-file', '-s', `${ref}:${filePath}`],
      { timeoutMs: 10_000, maxBuffer: 1024 * 1024 },
    )
    const size = Number.parseInt(output.trim(), 10)
    return Number.isFinite(size) ? size : null
  } catch {
    return null
  }
}

/**
 * 获取指定 commit 中某个文件的内容
 * @returns {Promise<{ text: string|null, tooLarge: boolean }>}
 *   text 为 null 且 tooLarge=false 表示该 revision 下文件不存在
 */
async function getFileContent(repoPath, ref, filePath) {
  const size = await getBlobSize(repoPath, ref, filePath)
  if (size !== null && size > MAX_DIFF_FILE_BYTES) {
    return { text: null, tooLarge: true }
  }

  try {
    const text = await runGit(
      repoPath,
      ['show', `${ref}:${filePath}`],
      { ...DIFF_GIT_OPTIONS, maxBuffer: MAX_DIFF_FILE_BYTES + 1024 * 1024 },
    )
    return { text, tooLarge: false }
  } catch {
    return { text: null, tooLarge: false }
  }
}

/**
 * 获取该 commit 中指定文件的增删行数
 * @returns {Promise<{additions: number, deletions: number, isBinary: boolean, renamedFrom?: string}>}
 */
async function getNumstat(repoPath, commitHash, filePath) {
  const output = await runGit(
    repoPath,
    ['show', '--numstat', '--format=', commitHash, '--', filePath],
    DIFF_GIT_OPTIONS,
  )
  for (const line of output.split('\n')) {
    const parsed = parseNumstatLine(line)
    if (parsed) return parsed
  }
  return { additions: 0, deletions: 0, isBinary: false }
}

/**
 * 处理 diff 详情请求
 * WebSocket 消息类型: request_diff
 */
export async function handleRequestDiff(ws, message) {
  const { repoPath: rawRepoPath, commitHash, filePath } = message

  const reply = (fields) => {
    ws.send(JSON.stringify({
      type: 'diff_detail',
      repoPath: rawRepoPath,
      commitHash,
      filePath,
      oldContent: null,
      newContent: null,
      additions: 0,
      deletions: 0,
      ...fields,
    }))
  }

  try {
    const repoPath = validateRepoPathForWS(rawRepoPath)
    if (!repoPath) {
      return reply({ error: '不是有效的Git仓库或路径不合法' })
    }
    if (!commitHash || typeof commitHash !== 'string' || !/^[0-9a-f]{4,40}$/i.test(commitHash)) {
      return reply({ error: '无效的 commitHash' })
    }
    if (
      !filePath ||
      typeof filePath !== 'string' ||
      filePath.includes('\0') ||
      filePath.length > MAX_FILE_PATH_LENGTH
    ) {
      return reply({ error: '无效的 filePath' })
    }

    // 增删行数 + 二进制判定。numstat 失败说明 commitHash 无效等硬错误，直接回 error
    let stat
    try {
      stat = await getNumstat(repoPath, commitHash, filePath)
    } catch (err) {
      return reply({ error: `Failed to get diff: ${err.message}` })
    }

    if (stat.isBinary) {
      return reply({ isBinary: true })
    }

    // 新内容：本 commit 下的文件内容（文件被删除时不存在 -> null）
    const newResult = await getFileContent(repoPath, commitHash, filePath)
    if (newResult.tooLarge) {
      return reply({ error: `文件超过 ${MAX_DIFF_FILE_BYTES / 1024 / 1024}MB，无法在线对比` })
    }

    // 父内容：父 commit 下的文件内容（文件新增或根 commit 时不存在 -> null）
    // 重命名场景下父内容位于旧路径
    const oldResult = await getFileContent(repoPath, `${commitHash}^`, stat.renamedFrom || filePath)
    if (oldResult.tooLarge) {
      return reply({ error: `文件超过 ${MAX_DIFF_FILE_BYTES / 1024 / 1024}MB，无法在线对比` })
    }

    reply({
      oldContent: oldResult.text,
      newContent: newResult.text,
      additions: stat.additions,
      deletions: stat.deletions,
    })
  } catch (error) {
    // 兜底：任何未预期的失败都不得击穿连接
    reply({ error: `Failed to get diff: ${error.message}` })
  }
}
