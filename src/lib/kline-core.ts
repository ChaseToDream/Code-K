/**
 * K 线核心逻辑 — 前后端共享的唯一实现位于 shared/kline-core.js。
 * 此文件仅保留类型化入口，避免历史导入路径失效。
 */
export {
  generateRepoId,
  generateTicker,
  createCandle,
  calcChangePercent,
} from '../../shared/kline-core.js'

export type { CandleFileChange } from '../../shared/kline-core.js'
