import type { Plugin } from 'vite'
export type BundledNotices = {
  version: number
  coverage: string
  missing: string[]
  notices: Array<{ id: string; text: string; components?: string[] }>
}
export function collectBundledNotices(
  root: string,
  moduleIds?: string[],
  native?: unknown
): BundledNotices
export function bundledNotices(options: { root: string; nativeFile?: string }): Plugin
