import { contextBridge, ipcRenderer } from 'electron'

/**
 * Electron 预加载脚本
 * 在渲染进程中暴露安全的 API
 */

export interface ElectronAPI {
  /** 内嵌后端动态端口 */
  backendPort: number
  /** 内嵌后端访问 token（HTTP 走 X-CodeK-Token，WS 走 ?token=） */
  backendToken: string

  // 对话框
  selectFolder: () => Promise<string | null>

  // 应用信息
  getVersion: () => Promise<string>
  getPlatform: () => Promise<string>

  // 窗口控制
  minimizeWindow: () => Promise<void>
  maximizeWindow: () => Promise<void>
  closeWindow: () => Promise<void>

  // 菜单事件监听
  onMenuOpenRepo: (callback: (path: string) => void) => () => void
}

// 主进程在创建窗口前已注册该同步通道
const backendInfo = ipcRenderer.sendSync('backend:getInfo') as
  | { port?: number; token?: string }
  | undefined

const api: ElectronAPI = {
  backendPort: typeof backendInfo?.port === 'number' ? backendInfo.port : 3001,
  backendToken: typeof backendInfo?.token === 'string' ? backendInfo.token : '',

  /**
   * 打开文件夹选择对话框
   */
  selectFolder: () => ipcRenderer.invoke('dialog:selectFolder'),

  /**
   * 获取应用版本号
   */
  getVersion: () => ipcRenderer.invoke('app:getVersion'),

  /**
   * 获取操作系统平台
   */
  getPlatform: () => ipcRenderer.invoke('app:getPlatform'),

  /**
   * 最小化窗口
   */
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),

  /**
   * 最大化/还原窗口
   */
  maximizeWindow: () => ipcRenderer.invoke('window:maximize'),

  /**
   * 关闭窗口
   */
  closeWindow: () => ipcRenderer.invoke('window:close'),

  /**
   * 监听菜单"打开仓库"事件
   * @returns 取消监听的函数
   */
  onMenuOpenRepo: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, path: string) => callback(path)
    ipcRenderer.on('menu-open-repo', handler)
    return () => ipcRenderer.off('menu-open-repo', handler)
  },
}

// 暴露 API 到 window.electron
contextBridge.exposeInMainWorld('electron', api)

// 类型声明扩展
declare global {
  interface Window {
    electron: ElectronAPI
  }
}
