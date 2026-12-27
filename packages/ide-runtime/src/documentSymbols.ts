/** LSP documentSymbol helpers for the command bar `@` mode. */

import { oneShotRequest } from './lspRequests'
import type { LspRequestConnection } from './lspRequests'

export type CommandBarSymbol = {
  name: string
  kind: number
  path: string
  line: number
  column: number
  detail?: string
}

type LspSymbol = {
  name?: string
  kind?: number
  detail?: string
  location?: {
    uri?: string
    range?: { start?: { line?: number; character?: number } }
  }
  range?: { start?: { line?: number; character?: number } }
  selectionRange?: { start?: { line?: number; character?: number } }
  children?: LspSymbol[]
}

function flattenSymbols(symbols: LspSymbol[], path: string, out: CommandBarSymbol[]): void {
  for (const symbol of symbols) {
    const start =
      symbol.selectionRange?.start ?? symbol.range?.start ?? symbol.location?.range?.start
    out.push({
      name: String(symbol.name ?? 'symbol'),
      kind: Number(symbol.kind ?? 0),
      path,
      line: (start?.line ?? 0) + 1,
      column: (start?.character ?? 0) + 1,
      detail: symbol.detail ? String(symbol.detail) : undefined
    })
    if (Array.isArray(symbol.children) && symbol.children.length > 0) {
      flattenSymbols(symbol.children, path, out)
    }
  }
}

/**
 * Request `textDocument/documentSymbol` over an LSP transport.
 * Returns a flat list suitable for the command bar.
 */
export function requestDocumentSymbols(
  connection: LspRequestConnection,
  fileUri: string,
  projectPath: string
): Promise<CommandBarSymbol[]> {
  return oneShotRequest(
    connection,
    'textDocument/documentSymbol',
    { textDocument: { uri: fileUri } },
    'salp-doc-symbols',
    result => {
      const list = Array.isArray(result) ? (result as LspSymbol[]) : []
      const out: CommandBarSymbol[] = []
      flattenSymbols(list, projectPath, out)
      return out
    }
  )
}

type LspWorkspaceSymbol = {
  name?: string
  kind?: number
  location?: {
    uri?: string
    range?: { start?: { line?: number; character?: number } }
  }
}

/**
 * Request `workspace/symbol` over an LSP transport. Symbols outside the
 * project (no project path) are dropped.
 */
export function requestWorkspaceSymbols(
  connection: LspRequestConnection,
  query: string,
  toProjectPath: (uri: string) => string | null,
  signal?: AbortSignal
): Promise<CommandBarSymbol[]> {
  return oneShotRequest(
    connection,
    'workspace/symbol',
    { query },
    'salp-workspace-symbols',
    result => {
      const list = Array.isArray(result) ? (result as LspWorkspaceSymbol[]) : []
      const out: CommandBarSymbol[] = []
      for (const symbol of list) {
        const uri = symbol.location?.uri
        const path = typeof uri === 'string' ? toProjectPath(uri) : null
        if (!path) continue
        const start = symbol.location?.range?.start
        out.push({
          name: String(symbol.name ?? 'symbol'),
          kind: Number(symbol.kind ?? 0),
          path,
          line: (start?.line ?? 0) + 1,
          column: (start?.character ?? 0) + 1
        })
      }
      return out
    },
    signal
  )
}
