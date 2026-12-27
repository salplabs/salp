import type { ExplorerCommands, ExplorerSnapshot } from './contracts'

export type SolidExplorerProps = { state: ExplorerSnapshot; commands: ExplorerCommands }
export const EMPTY_KEYS: readonly string[] = []
