import type { EditorPanelLayoutState } from '~/workbench/panels/editorPanels'

/** What the Visual Editor restores when its tab is reopened or switched back to. */
export type JsonFormViewState = {
  expanded: string[]
  collapsed: string[]
  selectedPointer: string | null
  query: string
  showAllOptional: boolean
  showKeys: boolean
  /** The group shown in the main pane. */
  focus: string
  /** Outline and settings panel layout. */
  panels: Partial<EditorPanelLayoutState> | null
}

const KEY = 'jsonForm'

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

export function jsonFormViewState(
  viewState: Record<string, unknown> | null | undefined
): JsonFormViewState {
  const raw = viewState?.[KEY]
  const stored =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    expanded: strings(stored.expanded),
    collapsed: strings(stored.collapsed),
    selectedPointer: typeof stored.selectedPointer === 'string' ? stored.selectedPointer : null,
    query: typeof stored.query === 'string' ? stored.query : '',
    showAllOptional: stored.showAllOptional === true,
    showKeys: stored.showKeys === true,
    focus: typeof stored.focus === 'string' ? stored.focus : '',
    panels:
      stored.panels && typeof stored.panels === 'object' && !Array.isArray(stored.panels)
        ? (stored.panels as Partial<EditorPanelLayoutState>)
        : null
  }
}

export function writeJsonFormViewState(
  viewState: Record<string, unknown>,
  state: JsonFormViewState
) {
  viewState[KEY] = state
}
