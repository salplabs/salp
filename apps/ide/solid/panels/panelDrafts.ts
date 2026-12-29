import { createMemo, untrack } from 'solid-js'
import { useLocalPanelDraft, type PanelDraft } from '../sidebar/useLocalPanelDraft'
import type {
  NativePanelId,
  NativePanelsCommands,
  NativePanelsSnapshot,
  SearchSettings
} from './contracts'

type Definition = {
  defaults: PanelDraft
  read(state: NativePanelsSnapshot): PanelDraft
  restore(commands: NativePanelsCommands, value: PanelDraft): void
}
export const SEARCH_DRAFT_DEFAULTS: SearchSettings = {
  query: '',
  replacement: '',
  include: '',
  exclude: '',
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  showReplace: false,
  showDetails: false
}
/** Source Control keeps its commit message itself. */
type DraftPane = Exclude<NativePanelId, 'sourceControl'>
const DEFINITIONS: Record<DraftPane, Definition> = {
  search: {
    defaults: SEARCH_DRAFT_DEFAULTS,
    read: ({ search }) =>
      Object.fromEntries(
        Object.keys(SEARCH_DRAFT_DEFAULTS).map(key => [key, search[key as keyof SearchSettings]])
      ),
    restore: (commands, value) => commands.search.restore(value as SearchSettings)
  },
  agent: {
    defaults: { filter: '' },
    read: state => ({ filter: state.agent.filter }),
    restore: (commands, value) => commands.agent.filter(String(value.filter))
  },
  worlds: {
    defaults: { filter: '' },
    read: state => ({ filter: state.worlds.filter }),
    restore: (commands, value) => commands.worlds.filter(String(value.filter))
  },
  extensions: {
    defaults: { filter: '' },
    read: state => ({ filter: state.extensions.filter }),
    restore: (commands, value) => commands.extensions.filter(String(value.filter))
  }
}
export function usePanelDraft(props: {
  pane: NativePanelId
  workspaceKey?: string | null
  state: NativePanelsSnapshot
  commands: NativePanelsCommands
}) {
  const pane = createMemo(() => (props.pane === 'sourceControl' ? null : props.pane))
  useLocalPanelDraft({
    scope: () => (pane() && props.workspaceKey) ?? null,
    epoch: () => (pane() ? props.state[pane()!].revision : 0),
    pane: () => props.pane,
    defaults: () => (pane() ? DEFINITIONS[pane()!].defaults : {}),
    read: () => (pane() ? DEFINITIONS[pane()!].read(props.state) : {}),
    restore: value => untrack(() => pane() && DEFINITIONS[pane()!].restore(props.commands, value))
  })
}
