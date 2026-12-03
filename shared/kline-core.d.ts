import type { CandleData, CommitInfo } from '../src/lib/types'

export function generateRepoId(repoPath: string): string
export function generateTicker(path: string): string

export interface CandleFileChange {
  additions: number
  deletions: number
  oldContent?: string
  newContent?: string
}

export function createCandle(
  commit: CommitInfo,
  fileChange: CandleFileChange | undefined,
  open: number,
  close: number,
): CandleData

export function countTextLines(text: string): number

export function calcChangePercent(lastCandle: Pick<CandleData, 'open' | 'close'>): number
