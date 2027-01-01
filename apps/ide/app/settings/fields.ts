import type { PreferenceDefinition } from './preferenceDefinitions'

export type SettingsField = Omit<
  PreferenceDefinition,
  'key' | 'desktopOnly' | 'default' | 'group'
> & {
  disabled?: boolean
  /** Why the last change could not be saved. */
  error?: string
  id: string
  group?: string
  value: string | number | boolean
  /** Value restored by reset. Fields without one cannot be reset. */
  default?: string | number | boolean
}
export type SettingsSection = {
  id: string
  label: string
  icon?: string
  category?: string
  description?: string
  groups?: readonly { id: string; label: string; description?: string }[]
}
export type EditorDefaultRow = Pick<
  import('~/files/editorDefaults').EditorFileCategory,
  'balanced' | 'artist' | 'binary'
> & {
  id: string
  label: string
  icon: string
  value: string
  options: readonly { value: string; label: string; icon?: string }[]
}
