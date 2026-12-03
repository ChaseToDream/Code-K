import esbuild from 'esbuild'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { writeFileSync } from 'node:fs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const projectRoot = join(__dirname, '..')
const electronOutDir = join(projectRoot, 'electron', 'out')
const serverOutDir = join(projectRoot, 'server-out')

// 用命令行标记控制构建配置，避免依赖 Windows 专用的 `set` / POSIX 的 `export`
const isProduction = process.argv.includes('--production') || process.env.NODE_ENV === 'production'
const nodeEnv = JSON.stringify(isProduction ? 'production' : 'development')

// ==================== Electron 构建 ====================

/** 主进程打包配置 */
const mainConfig = {
  entryPoints: [join(projectRoot, 'electron', 'main.ts')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  outfile: join(electronOutDir, 'main.js'),
  format: 'esm',
  external: ['electron', 'fsevents'],
  sourcemap: true,
  define: {
    'process.env.NODE_ENV': nodeEnv,
  },
}

/** preload 打包配置 - 必须打包成单文件 IIFE，因为 sandbox 模式不支持 ESM */
const preloadConfig = {
  entryPoints: [join(projectRoot, 'electron', 'preload.ts')],
  bundle: true,
  platform: 'browser',
  target: 'chrome120',
  outfile: join(electronOutDir, 'preload.js'),
  format: 'iife',
  sourcemap: true,
  external: ['electron'],
}

// ==================== Server 构建 ====================

/** 后端服务打包 - 打包成单文件，避免携带 node_modules */
const serverConfig = {
  entryPoints: [join(projectRoot, 'server', 'index.js')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  outfile: join(serverOutDir, 'index.js'),
  format: 'esm',
  // ws 为纯 JS，可打包；其可选原生加速模块保持 external
  external: ['bufferutil', 'utf-8-validate'],
  // esbuild 打包 CJS 依赖（ws）后仍会出现动态 require，ESM 下需注入 createRequire
  banner: {
    js: "import { createRequire as __codekCreateRequire } from 'node:module'; const require = __codekCreateRequire(import.meta.url);",
  },
  sourcemap: true,
  // 排除测试文件
  ignoreAnnotations: true,
}

const electronConfigs = [mainConfig, preloadConfig]
const allConfigs = [...electronConfigs, serverConfig]

await Promise.all(allConfigs.map(c => esbuild.build(c)))

// 后端以 ESM 输出；打包后服务器目录不在项目 package.json 的 type=module 作用域内，
// 必须显式放置 package.json，否则 Node 会按 CommonJS 解析并报 "Cannot use import statement outside a module"。
writeFileSync(
  join(serverOutDir, 'package.json'),
  JSON.stringify({ type: 'module', private: true }, null, 2),
  'utf-8',
)

console.log('Electron + Server build complete.')
