import type { EditorPanelCachePort } from '~/workbench/panels/editorPanelLayoutCache'
import type { LanguageServerConnection } from '@salpland/ide-runtime/browser'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import type { IdeLanguageClient } from '~/workbench/lsp/ideLanguageClient'
import type { FlowQuickAddContext } from '../flowQuickAdd'
import type { FlowPendingPort } from './connections'

export type FlowEditorWorkspaceProps = {
  panelCache?: EditorPanelCachePort
  documentKey: string
  viewState?: Record<string, unknown>
  modelValue: string
  layoutValue: string
  sourceResource?: DocumentResource<unknown>
  layoutResource?: DocumentResource<unknown>
  readonly?: boolean
  filePath: string
  parseJsonc?: (source: string) => Promise<unknown> | unknown
  lspConnection?: LanguageServerConnection | null
  lspClient?: IdeLanguageClient | null
  lspUri?: string | null
  onOpenSource?: () => void
  onStateChange?: (state: unknown) => void
}

export type FlowPoint = { x: number; y: number }
export type PendingPort = FlowPendingPort

export type FlowQuickAddState = {
  /** Canvas-relative screen position of the palette. */
  screen: FlowPoint
  /** World position where the new item is placed. */
  world: FlowPoint
  context: FlowQuickAddContext
  /** A wire dropped on empty canvas, completed by the chosen item. */
  connection?: PendingPort
}

export type FlowContextTarget =
  | { kind: 'canvas'; world: FlowPoint; screen: FlowPoint }
  | { kind: 'node'; nodeId: string; world: FlowPoint; screen: FlowPoint }
  | { kind: 'group'; groupId: string; world: FlowPoint; screen: FlowPoint }
  | { kind: 'edge'; edgeId: string; world: FlowPoint; screen: FlowPoint }
