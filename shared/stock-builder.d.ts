import type { CommitDiff, FileStock } from '../src/lib/types'

export type BaselineLines = Record<string, number> | Map<string, number>

export function buildFileStocks(
  commits: CommitDiff[],
  repoId?: string,
  baselineLines?: BaselineLines,
): FileStock[]

export function applyCommitsToStocks(
  existingStocks: FileStock[],
  newCommits: CommitDiff[],
  repoId: string,
  baselineLines?: BaselineLines,
): FileStock[]

export function pickBaselineLines(
  commits: CommitDiff[],
  baselineLines?: BaselineLines,
): Record<string, number> | undefined
