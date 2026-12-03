import { spawn } from 'node:child_process'
import { resolve, sep } from 'node:path'
import { statSync } from 'node:fs'

/**
 * 校验 repoPath 是否为合法的绝对路径且指向真实目录
 * @param {string} repoPath
 * @returns {string} 规范化后的绝对路径
 */
function validateRepoPath(repoPath) {
  if (!repoPath || typeof repoPath !== 'string') {
    throw new Error('仓库路径不能为空')
  }

  // 必须是绝对路径，禁止相对路径和 .. 遍历
  const normalized = resolve(repoPath)
  if (!normalized.startsWith(sep) && !/^[A-Za-z]:[\\/]/.test(normalized)) {
    throw new Error('仓库路径必须是绝对路径')
  }

  // 禁止包含 null 字节
  if (normalized.includes('\0')) {
    throw new Error('仓库路径包含非法字符')
  }

  // 校验目标为真实目录
  try {
    const st = statSync(normalized)
    if (!st.isDirectory()) {
      throw new Error('仓库路径不是目录')
    }
  } catch (err) {
    throw new Error(`仓库路径不可访问: ${err.message}`, { cause: err })
  }

  return normalized
}

/**
 * 校验 git 参数。
 *
 * 注入防护由 `shell: false` 保证，因此这里不再用字符黑名单（会误杀 `src/app/[id].tsx`
 * 这类合法路径）。仅做类型与 NUL 字节校验；需要把用户输入当路径/ref 使用时，
 * 调用方必须自行加 `--` 分隔符或校验前导 `-`。
 *
 * @param {string[]} args
 */
function validateGitArgs(args) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new Error('git 参数不能为空')
  }

  for (const arg of args) {
    if (typeof arg !== 'string') {
      throw new Error('git 参数必须是字符串')
    }
    if (arg.includes('\0')) {
      throw new Error('git 参数包含非法字符')
    }
  }
}

const DEFAULT_GIT_TIMEOUT_MS = 120_000
const DEFAULT_GIT_MAX_BUFFER = 64 * 1024 * 1024

/**
 * 执行 git 命令并返回输出
 *
 * @param {string} repoPath
 * @param {string[]} args
 * @param {{ timeoutMs?: number, maxBuffer?: number }} [options]
 *   timeoutMs — 超时后强制终止子进程（默认 120s）
 *   maxBuffer — stdout + stderr 的最大字符数（默认 64MB），超出即终止
 * @returns {Promise<string>}
 */
export function runGit(repoPath, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const maxBuffer = options.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER

  return new Promise((resolve, reject) => {
    let validatedPath
    try {
      validatedPath = validateRepoPath(repoPath)
      validateGitArgs(args)
    } catch (err) {
      return reject(err)
    }

    const child = spawn('git', args, {
      cwd: validatedPath,
      env: { ...process.env, LANG: 'en_US.UTF-8' },
      shell: false, // 显式禁用 shell，防止注入
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          fail(new Error(`git ${args[0] ?? ''} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      : null

    /** 统一失败入口：只结算一次，并终止子进程 */
    function fail(error) {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已退出
      }
      reject(error)
    }

    function appendChunk(target, chunk) {
      if (settled) return
      const text = chunk.toString('utf8')
      if (target === 'stdout') stdout += text
      else stderr += text
      if (stdout.length + stderr.length > maxBuffer) {
        fail(new Error(`git ${args[0] ?? ''} output exceeded ${maxBuffer} bytes`))
      }
    }

    child.stdout?.on('data', (d) => appendChunk('stdout', d))
    child.stderr?.on('data', (d) => appendChunk('stderr', d))

    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (code !== 0 && code !== 1) {
        reject(new Error(`git ${args.join(' ')} failed: ${stderr}`))
        return
      }
      resolve(stdout)
    })

    child.on('error', fail)
  })
}
