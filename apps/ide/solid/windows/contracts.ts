import type { useColorMode } from '~/composables/useColorMode'
import type { Session } from '~/session/createSession'
import type { WorkbenchCommands } from '../runtime/hostContracts'

export type SettingsField = {
  disabled?: boolean
  /** Why the last change could not be saved. */
  error?: string
  id: string
  section: string
  group?: string
  kind: 'number' | 'text' | 'secret' | 'boolean' | 'select'
  label: string
  description?: string
  keywords?: string
  value: string | number | boolean
  /** Value restored by reset; fields without one cannot be reset. */
  default?: string | number | boolean
  min?: number
  max?: number
  placeholder?: string
  unit?: string
  options?: readonly { label: string; value: string; description?: string }[]
}
export type SettingsSection = {
  id: string
  label: string
  icon?: string
  category?: string
  description?: string
  groups?: readonly { id: string; label: string; description?: string }[]
}
export type EditorDefaultRow = {
  id: string
  label: string
  icon: string
  value: string
  options: readonly { value: string; label: string; icon?: string }[]
}
export type SettingsAction = {
  id: string
  label: string
  category?: string
  /** Every shortcut that triggers the action, each as display parts. */
  shortcuts: string[][]
  /** The user changed, added or removed shortcuts. */
  modified?: boolean
}
/** A shortcut while it is being recorded, before it is saved. */
export type KeybindDraft = {
  /** Display parts; only the held modifiers until a non-modifier key arrives. */
  keys: string[]
  /** `keys` is a full shortcut, not one with modifiers still held for its next stroke. */
  complete: boolean
  /** What saving now would store; while a chord's second stroke is pending, its first stroke. */
  bind?: import('~/utils/actions').ActionKeybind
  /** Other commands this shortcut collides with. */
  conflicts: string[]
  /** Why the held keys cannot become a shortcut. */
  problem?: string
}

/** What the open session gives its windows, which make their own settings and tours of it. */
export type WindowsModel = {
  session: Pick<
    Session,
    | 'shell'
    | 'layout'
    | 'library'
    | 'editor'
    | 'output'
    | 'files'
    | 'creation'
    | 'exportDialog'
    | 'deviceLink'
    | 'buildMethod'
    | 'liveReload'
  >
  commands: WorkbenchCommands
  colorMode: ReturnType<typeof useColorMode>
}
