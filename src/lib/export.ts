import type { IChartApi } from 'lightweight-charts'
import type { FileStock } from './types'

/**
 * 转义单个 CSV 单元格：
 *  - 双引号加倍，并用双引号包裹（兼容路径/提交信息中的逗号与引号）
 *  - guardFormula 时对以 = + - @ 制表符/回车开头的文本加前导单引号，
 *    防止 Excel / WPS 把文件名当作公式执行（CSV 注入）
 */
export function escapeCsvCell(value: string, guardFormula = true): string {
  let text = value
  if (guardFormula && /^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`
  }
  return `"${text.replace(/"/g, '""')}"`
}

export function exportToCSV(stocks: FileStock[], filename: string = 'stocks.csv'): void {
  const headers = ['文件路径', '股票代码', '状态', '当前行数', '涨跌幅(%)', '总新增', '总删除', '提交次数']

  const rows = stocks.map(stock => [
    escapeCsvCell(stock.path),
    escapeCsvCell(stock.ticker),
    escapeCsvCell(stock.status),
    // 数值列不启用公式前缀，避免负数变成文本
    escapeCsvCell(stock.currentLines.toString(), false),
    escapeCsvCell(stock.changePercent.toFixed(2), false),
    escapeCsvCell(stock.totalAdditions.toString(), false),
    escapeCsvCell(stock.totalDeletions.toString(), false),
    escapeCsvCell(stock.candles.length.toString(), false),
  ])

  const csvContent = [
    headers.map(header => escapeCsvCell(header, false)).join(','),
    ...rows.map(row => row.join(','))
  ].join('\n')

  const blob = new Blob(['\ufeff' + csvContent], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

/**
 * 导出 K 线图表为 PNG
 * @param chart lightweight-charts 的 IChartApi 实例；为 null 时静默返回
 * @param filename 下载文件名
 */
export function exportChartAsPNG(chart: IChartApi | null, filename: string): void {
  if (!chart) return

  const link = document.createElement('a')
  link.download = filename
  link.href = chart.takeScreenshot().toDataURL('image/png')
  link.click()
}

export function exportStockDetails(stock: FileStock): void {
  const data = {
    path: stock.path,
    ticker: stock.ticker,
    status: stock.status,
    currentLines: stock.currentLines,
    changePercent: stock.changePercent,
    totalAdditions: stock.totalAdditions,
    totalDeletions: stock.totalDeletions,
    firstCommit: stock.firstCommit,
    lastCommit: stock.lastCommit,
    candles: stock.candles.map(c => ({
      time: new Date(c.time * 1000).toISOString(),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      commitMessage: c.commitMessage,
      commitHash: c.commitHash,
      author: c.author,
    })),
  }

  const jsonContent = JSON.stringify(data, null, 2)
  const blob = new Blob([jsonContent], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${stock.ticker}_details.json`
  link.click()
  URL.revokeObjectURL(url)
}
