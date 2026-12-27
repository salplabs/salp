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
const DEFINITIONS: Record<NativePanelId, Definition> = {
  search: {
    defaults: SEARCH_DRAFT_DEFAULTS,
    read: ({ search }) =>
      Object.fromEntries(
        Object.keys(SEARCH_DRAFT_DEFAULTS).map(key => [key, search[key as keyof SearchSettings]])
      ),
    restore: (commands, value) => commands.search.restore(value as SearchSettings)
  },
  sourceControl: {
    // View mode already has its canonical global preference; commit drafts are project-local.
    defaults: { message: '' },
    read: state => ({ message: state.sourceControl.message }),
    restore: (commands, value) => commands.sourceControl.setMessage(String(value.message))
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
  const definition = createMemo(() => DEFINITIONS[props.pane])
  useLocalPanelDraft({
    scope: () => props.workspaceKey ?? null,
    epoch: () => props.state[props.pane].revision,
    pane: () => props.pane,
    defaults: () => definition().defaults,
    read: () => definition().read(props.state),
    restore: value => untrack(() => definition().restore(props.commands, value))
  })
}
