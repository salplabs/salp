import type { MinecraftEdition, BdsSettings, ReloadPolicy } from '@salpland/ide-runtime/protocol'
import type { LiveModel } from '../editor/nativePane'
import type { PanelHost } from '../../app/components/panel/panelHost'

/** Presentation models contain values only; commands retain the canonical session owner. */
export type WindowModel<S, C> = LiveModel<S, C>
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
export type VanillaSettingsSnapshot = {
  /** Published releases, for the version field. */
  releases: {
    loading: boolean
    error: string | null
    entries: import('@salpland/protocol').VanillaRelease[]
  }
  /** The shared vanilla packs state: what is installed and the install task. */
  packs: { state: import('~/shared/vanillaPacks').VanillaPacksState; canDownload: boolean }
  /** Settings › Storage: device caches and the open project's `salp/.local/` entries. */
  storage: {
    loaded: boolean
    loading: boolean
    entries: readonly {
      id: string
      label: string
      bytes: number
      files?: number
      inUse?: boolean
      area?: import('@salpland/protocol').StorageArea
      areaLabel?: string
      scope?: import('@salpland/protocol').StorageScope
      rebuildable?: boolean
      removable?: boolean
      edition?: string
      version?: string
    }[]
    error: string | null
    removing: readonly string[]
    /** The open project's `salp/.local/` was listed (native projects only). */
    projectListed?: boolean
  }
}
export type UpdateSettingsSnapshot = {
  currentVersion: string
  /** Selected update channel. */
  channel: string
  phase: 'idle' | 'available' | 'downloading' | 'ready' | 'installing'
  checking: boolean
  update: { version: string; channel: string; downgrade: boolean } | null
  progress: { downloaded: number; total: number | null } | null
  error: string | null
}
export type SettingsSnapshot = {
  open: boolean
  hasProject: boolean
  colorMode: string
  buildProfile: string
  buildProfiles: { name: string; description: string }[]
  /** Every profile in full, for the profile editor. */
  profiles: readonly import('@salpland/protocol').ProfileSummary[]
  /** Whether Build downloads an export instead of building into a target. */
  buildDownloads?: boolean
  /** The open project's pack ids. */
  packs?: readonly string[]
  /** Pages in navigation order; `category` groups them in the sidebar. */
  sections: SettingsSection[]
  categories?: readonly { id: string; label: string }[]
  /** Per-feature keybinding pages, loaded on demand. */
  featureKeybinds?: readonly { id: string; label: string }[]
  fields: SettingsField[]
  themes: { key: string; label: string; description?: string; mode: 'light' | 'dark' }[]
  globalThemes: Record<'light' | 'dark', string | null>
  workspaceThemes: Record<'light' | 'dark', string | null>
  /** Page to show when the dialog opens. */
  initialSection: string | null
  /** Default editor per Minecraft file type under the current workflow. */
  editorDefaults?: readonly EditorDefaultRow[]
  /** The first-run workflow choice is still outstanding. */
  workflowPending?: boolean
  /** What builds of the open project reload; null where they can't. */
  reloadPolicy?: ReloadPolicy | null
  /** Why the reload policy couldn't be saved or live reload couldn't start. */
  reloadError?: string | null
  /** Dedicated server state; null when this host cannot run one. */
  server: ServerSettingsState | null
  /** Vanilla pack version and download cache; absent when this host has none. */
  vanilla?: VanillaSettingsSnapshot
  /** Desktop updater status; absent in the browser. */
  updates?: UpdateSettingsSnapshot
}
export type ServerSettingsState = Pick<
  PanelHost['server'],
  'status' | 'settings' | 'versions' | 'pending' | 'error'
> & {
  /** The current build profile's `server` section, which overrides these settings at start. */
  pin?: { profile: string; edition?: MinecraftEdition; version?: string } | null
}
export type SettingsCommands = {
  close(): void
  clearEditorPanelCache(): void
  preference(id: string, value: unknown): void
  resetPreference(id: string): void
  /** Sets one file type's editor; leaves a preset for Custom while keeping the other rows. */
  editorDefault(category: string, editor: string): void
  /** First-run workflow choice; Custom continues in Settings. */
  chooseWorkflow(workflow: string): void
  colorMode(value: string): void
  buildProfile(name: string): void
  /** Remember what builds of the open project reload. */
  reloadPolicy(policy: ReloadPolicy): void
  profiles: {
    /** Save `draft`, which was named `previous`; resolves to the error, or null. */
    save(
      draft: import('~/shared/profileEdits').ProfileDraft,
      previous: string | null
    ): Promise<string | null>
    /** The profile `draft` would make of the saved `config.json`; null while it can't. */
    preview(
      draft: import('~/shared/profileEdits').ProfileDraft,
      previous: string | null
    ): Promise<import('@salpland/protocol').ProfileSummary | null>
    /** Remove a profile from `config.json`; built-in ones return to their defaults. */
    remove(name: string): Promise<string | null>
  }
  theme(scope: 'global' | 'workspace', mode: 'light' | 'dark', key: string | null): void
  loadKeybindPage(id: string): Promise<{ title: string; actions: SettingsAction[] }>
  /**
   * Previews what a key event would record for `id`; keyups only update the held modifiers.
   * With `first`, a stroke completes a chord that starts with it.
   */
  draftKeybind(
    event: KeyboardEvent,
    id?: string,
    first?: import('~/utils/actions').KeybindStroke
  ): KeybindDraft
  /** Saves a draft's shortcut, replacing shortcut `index` or adding one. */
  capture(id: string, bind: import('~/utils/actions').ActionKeybind, index?: number): boolean
  /** Removes one shortcut; removing the last leaves the action unbound. */
  removeKeybind(id: string, index: number): void
  /** Restores the default shortcuts. */
  resetKeybind(id: string): void
  vanilla: {
    loadReleases(): void
    /** Every area, or only `areas` (the Vanilla Packs page sizes only its own). */
    loadStorage(areas?: import('@salpland/protocol').StorageArea[]): void
    removeStorage(id: string): void
    /** Ask which release to install, then install it. */
    request(): void
    /** Check the installed release again. */
    refresh(): void
  }
  updates: {
    check(): void
    /** Starts the background download, including a confirmed downgrade. */
    download(): void
    /** Downloads one exact release after the user confirmed the warning. */
    installVersion(version: string): void
    openReleases(): void
    restart(): void
  }
  server: {
    updateSettings(settings: BdsSettings): void
    loadVersions(edition: MinecraftEdition): void
    openLocalNetworkSettings(): void
    manageWorlds(): void
  }
}
export type SettingsModel = WindowModel<SettingsSnapshot, SettingsCommands>
export type GuidedToursModel = WindowModel<
  {
    tour: { id: import('~/shared/guidedTours').GuidedTourId; step: number } | null
    environment: import('~/shared/guidedTours').TourEnvironment
  },
  {
    setStep(step: number): void
    close(): void
    run(command: import('~/shared/guidedTours').TourCommand): void
  }
>
export type NativeWindowServices = {
  about?: import('./AboutLauncher').AboutModel
  tours?: GuidedToursModel
  library: import('../library/contracts').LibraryModel
  settings: SettingsModel
  creation: import('./creationContracts').CreationModel
  exporting?: import('./exportContracts').ExportModel
  device?: import('./deviceContracts').DeviceModel
  liveReload?: import('./deviceContracts').LiveReloadModel
}
