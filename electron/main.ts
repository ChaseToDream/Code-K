import { app, BrowserWindow, ipcMain, dialog, Menu, shell, Tray, nativeImage, powerMonitor } from 'electron'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { spawn, ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

// 环境判断
const isDev = process.env.NODE_ENV === 'development'

// 防止多开 - 必须在 app.whenReady() 之前调用
const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
}

// 窗口状态
let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let backendProcess: ChildProcess | null = null

// 内嵌后端：动态端口 + 一次性 token（创建窗口前确定）
let backendPort = 3001
let backendToken = ''

// 渲染进程通过同步 IPC 获取后端信息（preload 在窗口创建时读取）
ipcMain.on('backend:getInfo', (event) => {
  event.returnValue = { port: backendPort, token: backendToken }
})

// 性能监控
const perfMarks = {
  start: 0,
  backendReady: 0,
  windowReady: 0,
}

/**
 * 后端脚本路径。
 * 开发态：仓库根目录 server-out/index.js（__dirname 为 electron/out）
 * 打包态：extraResources 复制到 <resources>/server/index.js
 */
function getServerPath(): string {
  // 以 app.isPackaged 而不是 NODE_ENV 判断：electron:preview 也运行未打包代码
  return app.isPackaged
    ? join(process.resourcesPath, 'server', 'index.js')
    : join(__dirname, '..', '..', 'server-out', 'index.js')
}

/** 申请一个空闲端口（仅回环） */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error('无法分配后端端口'))
      })
    })
  })
}

/** 轮询健康检查，确认后端真正可用（而不是仅进程被创建） */
async function waitForBackend(port: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: backendToken ? { 'X-CodeK-Token': backendToken } : undefined,
      })
      if (res.ok) return
    } catch {
      // 后端尚未监听，继续等待
    }
    await new Promise(resolve => setTimeout(resolve, 300))
  }

  throw new Error(`后端健康检查超时（${timeoutMs}ms）`)
}

/**
 * 启动内嵌后端。
 * 使用 Electron 自身的 Node 运行时（ELECTRON_RUN_AS_NODE），不依赖用户安装 Node。
 */
function startBackend(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const serverPath = getServerPath()

    if (!existsSync(serverPath)) {
      reject(new Error(`后端服务文件不存在: ${serverPath}`))
      return
    }

    console.log('[Electron] 启动后端服务:', serverPath)

    let settled = false

    const child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PORT: String(port),
        CODEK_AUTH_TOKEN: backendToken,
        CODEK_CACHE_DIR: join(app.getPath('userData'), 'cache'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    backendProcess = child

    child.stdout?.on('data', (data: Buffer) => {
      console.log('[Backend]', data.toString().trim())
    })

    child.stderr?.on('data', (data: Buffer) => {
      console.error('[Backend Error]', data.toString().trim())
    })

    child.on('error', (err) => {
      console.error('[Backend Process Error]', err)
      if (!settled) {
        settled = true
        reject(err)
      }
    })

    child.on('exit', (code) => {
      console.log(`[Backend] 进程退出，代码: ${code}`)
      if (backendProcess === child) backendProcess = null
      if (!settled) {
        settled = true
        reject(new Error(`后端进程提前退出（code=${code}）`))
      }
    })

    waitForBackend(port).then(() => {
      if (settled) return
      settled = true
      perfMarks.backendReady = performance.now()
      console.log(`[Performance] 后端启动耗时: ${(perfMarks.backendReady - perfMarks.start).toFixed(0)}ms`)
      resolve()
    }).catch((err) => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已退出
      }
      reject(err)
    })
  })
}

/**
 * 启动后端并在端口冲突等情况下重试。
 * 成功后 backendPort 对渲染进程可见（preload 通过同步 IPC 读取）。
 */
async function ensureBackend(): Promise<void> {
  let lastError: unknown = null

  for (let attempt = 1; attempt <= 2; attempt++) {
    const port = await findFreePort()
    try {
      await startBackend(port)
      backendPort = port
      return
    } catch (err) {
      lastError = err
      console.error(`[Electron] 后端启动失败（第 ${attempt} 次）:`, err)
      stopBackend()
    }
  }

  throw lastError instanceof Error ? lastError : new Error('无法启动后端服务')
}

/**
 * 停止后端服务
 */
function stopBackend() {
  if (backendProcess) {
    console.log('[Electron] 停止后端服务')
    backendProcess.kill('SIGTERM')
    backendProcess = null
  }
}

/**
 * 创建主窗口 - 性能优化版本
 */
function createWindow() {
  if (!perfMarks.start) perfMarks.start = performance.now()

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    title: 'Code-K - 代码交易所',
    show: false, // 先不显示，等加载完成再显示，避免白屏
    backgroundColor: '#0a0e1a', // 与主题一致的背景色
    titleBarStyle: 'hidden', // Windows 隐藏默认标题栏
    titleBarOverlay: {
      color: '#0f172a',
      symbolColor: '#94a3b8',
      height: 36,
    },
    // 性能优化选项
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // 性能相关
      backgroundThrottling: true, // 后台时限制渲染
      offscreen: false,
      // 禁用不必要的功能
      webSecurity: !isDev, // 生产环境启用安全策略
      allowRunningInsecureContent: false,
    },
    // 窗口优化
    paintWhenInitiallyHidden: true,
    thickFrame: true, // Windows 原生边框
  })

  // 加载页面
  if (isDev) {
    mainWindow.loadURL('http://localhost:5173')
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  } else {
    // app.getAppPath() 指向 app.asar 根目录；dist 与其同级
    mainWindow.loadFile(join(app.getAppPath(), 'dist', 'index.html'))
  }

  // 加载完成后显示窗口（避免白屏）
  mainWindow.once('ready-to-show', () => {
    perfMarks.windowReady = performance.now()
    console.log(`[Performance] 窗口就绪耗时: ${(perfMarks.windowReady - perfMarks.start).toFixed(0)}ms`)

    mainWindow?.show()
    mainWindow?.focus()

    // 启动后清理控制台（生产环境）
    if (!isDev) {
      mainWindow?.webContents.executeJavaScript('console.clear()').catch(() => {})
    }
  })

  // 窗口关闭时隐藏到托盘（仅 Windows）
  mainWindow.on('close', (event) => {
    if (process.platform === 'win32' && tray) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // 窗口失去焦点时降低资源占用
  mainWindow.on('blur', () => {
    if (!isDev) {
      mainWindow?.webContents.setFrameRate(30) // 降低帧率
    }
  })

  mainWindow.on('focus', () => {
    mainWindow?.webContents.setFrameRate(60) // 恢复帧率
  })

  // 外部链接用系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  // 内存监控（每30秒）
  if (!isDev) {
    setInterval(() => {
      const usage = process.memoryUsage()
      console.log(`[Memory] RSS: ${(usage.rss / 1024 / 1024).toFixed(1)}MB, Heap: ${(usage.heapUsed / 1024 / 1024).toFixed(1)}MB`)
    }, 30000)
  }
}

/**
 * 创建系统托盘
 */
function createTray() {
  const iconPath = isDev
    ? join(__dirname, '..', '..', 'public', 'favicon.ico')
    : join(app.getAppPath(), 'dist', 'favicon.ico')

  let createdTray: Tray
  try {
    const trayIcon = nativeImage.createFromPath(iconPath)
    if (trayIcon.isEmpty()) {
      console.warn('[Electron] 托盘图标为空，跳过托盘创建:', iconPath)
      return
    }
    createdTray = new Tray(trayIcon.resize({ width: 16, height: 16 }))
  } catch (err) {
    console.error('[Electron] 创建托盘失败:', err)
    return
  }

  tray = createdTray
  createdTray.setToolTip('Code-K - 代码交易所')

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示主窗口',
      click: () => {
        if (mainWindow) {
          mainWindow.show()
          mainWindow.focus()
        } else {
          createWindow()
        }
      },
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        tray = null
        app.quit()
      },
    },
  ])

  createdTray.setContextMenu(contextMenu)
  createdTray.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.hide()
      } else {
        mainWindow.show()
      }
    } else {
      createWindow()
    }
  })
}

/**
 * 创建应用菜单（Windows 风格）
 */
function createMenu() {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: '文件',
      submenu: [
        {
          label: '打开仓库...',
          accelerator: 'Ctrl+O',
          click: async () => {
            const result = await dialog.showOpenDialog(mainWindow!, {
              properties: ['openDirectory'],
              title: '选择 Git 仓库',
            })
            if (!result.canceled && result.filePaths.length > 0) {
              mainWindow?.webContents.send('menu-open-repo', result.filePaths[0])
            }
          },
        },
        { type: 'separator' },
        {
          label: '退出',
          accelerator: 'Alt+F4',
          click: () => app.quit(),
        },
      ],
    },
    {
      label: '视图',
      submenu: [
        {
          label: '重新加载',
          accelerator: 'Ctrl+R',
          click: () => mainWindow?.webContents.reload(),
        },
        {
          label: '开发者工具',
          accelerator: 'F12',
          click: () => mainWindow?.webContents.toggleDevTools(),
        },
        { type: 'separator' },
        {
          label: '实际大小',
          accelerator: 'Ctrl+0',
          click: () => mainWindow?.webContents.setZoomLevel(0),
        },
        {
          label: '放大',
          accelerator: 'Ctrl+=',
          click: () => {
            const level = mainWindow?.webContents.getZoomLevel() || 0
            mainWindow?.webContents.setZoomLevel(level + 0.5)
          },
        },
        {
          label: '缩小',
          accelerator: 'Ctrl+-',
          click: () => {
            const level = mainWindow?.webContents.getZoomLevel() || 0
            mainWindow?.webContents.setZoomLevel(level - 0.5)
          },
        },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于 Code-K',
          click: () => {
            dialog.showMessageBox(mainWindow!, {
              type: 'info',
              title: '关于 Code-K',
              message: 'Code-K - 代码交易所',
              detail: '版本: 1.0.0\n把 Git 仓库当成股市来可视化。',
              buttons: ['确定'],
            })
          },
        },
      ],
    },
  ]

  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

// ==================== IPC 通信 ====================

/**
 * 处理选择文件夹请求
 */
ipcMain.handle('dialog:selectFolder', async () => {
  const result = await dialog.showOpenDialog(mainWindow!, {
    properties: ['openDirectory'],
    title: '选择 Git 仓库文件夹',
  })
  return result.canceled ? null : result.filePaths[0]
})

/**
 * 获取应用版本
 */
ipcMain.handle('app:getVersion', () => app.getVersion())

/**
 * 获取平台信息
 */
ipcMain.handle('app:getPlatform', () => process.platform)

/**
 * 窗口控制
 */
ipcMain.handle('window:minimize', () => mainWindow?.minimize())
ipcMain.handle('window:maximize', () => {
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize()
  } else {
    mainWindow?.maximize()
  }
})
ipcMain.handle('window:close', () => mainWindow?.close())

// ==================== 应用生命周期 ====================

// 第二个实例启动时的处理
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
})

app.whenReady().then(async () => {
  try {
    perfMarks.start = performance.now()

    // 生成一次性 token，并启动内嵌后端（动态端口，不依赖系统 Node）
    backendToken = randomUUID()
    await ensureBackend()

    // 创建窗口和菜单
    createMenu()
    createWindow()
    createTray()

    // 电源管理优化
    powerMonitor.on('suspend', () => {
      console.log('[Power] 系统休眠，暂停后台任务')
      mainWindow?.webContents.send('power-suspend')
    })

    powerMonitor.on('resume', () => {
      console.log('[Power] 系统恢复')
      mainWindow?.webContents.send('power-resume')
    })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow()
      } else {
        mainWindow?.show()
      }
    })
  } catch (err) {
    console.error('[Electron] 启动失败:', err)
    dialog.showErrorBox('启动失败', `无法启动后端服务: ${err instanceof Error ? err.message : String(err)}`)
    app.quit()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    stopBackend()
    app.quit()
  }
})

app.on('before-quit', () => {
  stopBackend()
})

// 垃圾回收提示（每5分钟）
if (!isDev) {
  setInterval(() => {
    if (global.gc) {
      global.gc()
      console.log('[GC] 手动触发垃圾回收')
    }
  }, 300000)
}
