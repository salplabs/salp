import { createMemo, createEffect, createSignal } from '@solidjs/signals'
import { editJsonc, setJsoncPath } from '@salplabs/json-source'
import { editorPanelLayoutCache } from '~/workbench/editorPanels/editorPanelLayoutCache'

import {
  preferenceIds,
  preferenceSnapshot,
  resetPreference,
  updatePreference,
  usePreferenceValues,
  type PreferenceId
} from './preferences'
import { APP_PREFERENCES, type PreferenceDefinition } from './preferenceDefinitions'
import {
  IDE_SETTINGS_CATEGORIES,
  IDE_SETTINGS_SECTIONS,
  UPDATES_SETTINGS_SECTION,
  type SettingsSectionDefinition
} from './sections'
import { editorChoices, editorDefaultsStore, selectedEditor } from '~/files/editorDefaults'
import type { MinecraftSyncController } from '~/minecraft/useMinecraftSync'
import type { Accessor } from '@solidjs/signals'
import type { PanelHost } from '~/workbench/output/panelHost'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import type { ExtensionHost } from '~/extensions/useExtensions'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import type { ActionRegistry } from '~/shell/actions/actions'
import type { createLayoutDialogs } from '~/session/layout'
import { installPlace, minecraftInstall } from '~/minecraft/useMinecraftSync'
import type { useColorMode } from './useColorMode'
import type { EditorDefaultRow, SettingsField } from './fields'
import {
  BUILT_IN_PROFILES,
  findProfile,
  offeredProfiles,
  profileDescription,
  serverPin,
  type ProfileSummary
} from '~/builds/buildProfiles'
import { removeProfile, writeProfile, type ProfileDraft } from '~/builds/profileEdits'

const MACHINE_ROWS = [
  {
    id: 'machine.minecraft',
    setting: 'minecraft',
    edition: 'stable',
    label: 'Minecraft'
  },
  {
    id: 'machine.minecraftPreview',
    setting: 'minecraftPreview',
    edition: 'preview',
    label: 'Minecraft Preview'
  }
] as const
import { createVanillaSettings } from './vanillaSettings'
import { nativeUpdater } from '~/shell/useNativeUpdate'

export type SettingsDependencies = {
  shell: {
    dialogs: Pick<
      ReturnType<typeof createLayoutDialogs>,
      'settingsOpen' | 'settingsSection' | 'closeSettings' | 'showSettings'
    >
    readonly hasProject: Accessor<boolean>
    readonly appActions: { readonly registry: ActionRegistry }
    readonly extensions: Pick<
      ExtensionHost,
      'themeOptions' | 'globalThemes' | 'workspaceThemes' | 'setTheme'
    >
    /** Where this computer's development builds go in Minecraft; desktop only. */
    readonly minecraftSync?: Pick<
      MinecraftSyncController,
      'available' | 'installs' | 'settings' | 'choose' | 'chooseFolder'
    >
    readonly buildProfiles: Accessor<readonly ProfileSummary[]>
    selectProfile(name: string): Promise<void>
    /** The open project's pack ids from `config.json`. */
    readonly packIds: Accessor<readonly string[]>
    /** Spaces per level of the project's JSON (`salp.format.indent`); null for tabs. */
    readonly indentSpaces: Accessor<number | null>
    /** Rewrite the saved `config.json` with `edit`, given its text and parsed value. */
    editProjectConfig(edit: (source: string, config: unknown) => string): Promise<void>
    /** The profiles of the saved `config.json` as `edit` would leave it. */
    previewProjectConfig(
      edit: (source: string, config: unknown) => string
    ): Promise<readonly ProfileSummary[]>
  }
  library: {
    readonly workspace: Pick<
      ReturnType<typeof useProjectWorkspace>,
      'buildProfile' | 'runtimeKind' | 'project'
    >
  }
  liveReload: Pick<
    ReturnType<typeof import('~/minecraft/useLiveReload').useLiveReload>,
    'status' | 'error' | 'setPolicy'
  >
  output: {
    readonly host: Pick<PanelHost, 'server'>
  }
  editor: { readonly documents: Pick<WorkspaceDocuments, 'tabState' | 'editors'> }
}

/** The open project's `salp.format.indent`, kept in its `config.json` rather than preferences. */
const PROJECT_INDENT = 'project.indent'
function isPreference(id: string): id is PreferenceId {
  return Object.hasOwn(APP_PREFERENCES, id)
}

const SERVER_SECTION: SettingsSectionDefinition = {
  id: 'dedicated-server',
  label: 'Dedicated Server',
  icon: 'i-lucide-server',
  category: 'project',
  description:
    'The local Bedrock Dedicated Server that phones, tablets and consoles on your network join to test this project.',
  groups: []
}

export type Settings = ReturnType<typeof createSettings>

/** What the settings window shows and does. */
export function createSettings(
  page: SettingsDependencies,
  colorMode: ReturnType<typeof useColorMode>
) {
  const { shell, library, output, editor } = page
  const preferences = usePreferenceValues()
  const catalog = editor.documents.editors
  const server = output.host.server
  const desktop = () => library.workspace.runtimeKind() === 'tauri'
  const insertAfter = (
    sections: readonly SettingsSectionDefinition[],
    id: (typeof IDE_SETTINGS_SECTIONS)[number]['id'],
    section: SettingsSectionDefinition
  ) => {
    const index = sections.findIndex(candidate => candidate.id === id)
    return [...sections.slice(0, index + 1), section, ...sections.slice(index + 1)]
  }
  const sections = createMemo(() => {
    let result: readonly SettingsSectionDefinition[] = IDE_SETTINGS_SECTIONS
    if (desktop()) result = insertAfter(result, 'keybinds', UPDATES_SETTINGS_SECTION)
    if (server.available) result = insertAfter(result, 'worlds', SERVER_SECTION)
    return result
  })
  const vanilla = createVanillaSettings(undefined, undefined, () => {
    const opened = library.workspace.project()
    return opened?.origin === 'native' ? opened.locationKey : undefined
  })
  createEffect(
    () =>
      shell.dialogs.settingsOpen() && shell.dialogs.settingsSection()?.split('#')[0] === 'vanilla',
    open => {
      if (open) {
        vanilla.loadReleases()
        vanilla.loadStorage(['vanilla'])
      }
    }
  )
  const editorDefaults = editorDefaultsStore()
  // The rows of a list stay the same objects, so a change never takes the focus from a control.
  const editorRows = createMemo(() => {
    const { openers } = catalog
    return catalog.categories
      .map((entry): EditorDefaultRow => ({
        id: entry.id,
        balanced: entry.balanced,
        artist: entry.artist,
        binary: entry.binary,
        label: entry.label,
        icon: entry.icon,
        get value() {
          return selectedEditor(entry, preferences.editorWorkflow(), editorDefaults.overrides())
        },
        options: editorChoices(entry, openers)
      }))
      .filter(row => row.options.length > 1)
  })
  const minecraft = shell.minecraftSync
  /** This computer's Minecraft and Preview rows, kept in `machine_v1.json` rather than preferences. */
  const machineField = ({
    id,
    edition,
    label,
    setting
  }: (typeof MACHINE_ROWS)[number]): SettingsField => {
    const current = () => minecraft?.settings()?.[setting] ?? { kind: 'auto' as const }
    const found = () => minecraftInstall(edition, minecraft?.installs() ?? [])
    const override = () => {
      const install = found()
      return install?.launcher === 'environment' ? install.comMojang : null
    }
    return {
      id,
      section: 'worlds',
      group: 'minecraft',
      kind: 'select',
      label,
      get description() {
        return override()
          ? `SALP_COM_MOJANG_PATH sends builds to ${override()}. Your selection applies when the variable is unset.`
          : `Where this computer puts development builds for ${label}. Automatic uses the install Salp finds; Off builds into the project’s target/packs folder.`
      },
      keywords: 'com.mojang development_behavior_packs target folder build into machine',
      get value() {
        return current().kind
      },
      default: 'auto',
      get options() {
        const chosen = current()
        return [
          {
            value: 'auto',
            label: 'Automatic',
            description: installPlace(found())
          },
          ...(chosen.kind === 'folder'
            ? [{ value: 'folder', label: 'Custom folder', description: chosen.path }]
            : []),
          {
            value: 'choose',
            label: 'Choose Folder…',
            description: 'A launcher’s com.mojang folder'
          },
          {
            value: 'off',
            label: 'Off',
            description: override()
              ? 'Applies when SALP_COM_MOJANG_PATH is unset'
              : 'Builds go to the project’s target/packs folder'
          }
        ]
      }
    }
  }
  const machineFields = MACHINE_ROWS.map(machineField)
  const [indentError, setIndentError] = createSignal<string | null>(null)
  const indentField: SettingsField = {
    id: PROJECT_INDENT,
    section: 'editor',
    group: 'formatting',
    kind: 'select',
    label: 'Indent with',
    description:
      'For this project, in the editor and salp fmt. Saved as salp.format.indent in config.json. With tabs, everyone can choose how wide they look.',
    keywords: 'tabs spaces indentation tab size accessibility format fmt',
    get value() {
      const spaces = shell.indentSpaces()
      return spaces === null ? 'tab' : String(spaces)
    },
    get error() {
      return indentError() ?? undefined
    },
    get options() {
      const spaces = shell.indentSpaces()
      const widths = [...new Set([2, 4, ...(spaces === null ? [] : [spaces])])].sort(
        (a, b) => a - b
      )
      return [
        { value: 'tab', label: 'Tabs' },
        ...widths.map(width => ({
          value: String(width),
          label: width === 1 ? '1 space' : `${width} spaces`
        }))
      ]
    }
  }
  /** The profiles to pick from here: a browser's Build downloads what they export. */
  const profileChoices = (profiles: readonly ProfileSummary[], current: string) =>
    offeredProfiles(profiles, !desktop(), current).map(profile => ({
      name: profile.name,
      description: profileDescription(profile, !desktop())
    }))
  const installing = () => vanilla.packs.state().install.kind === 'running'
  const vanillaVersions = () => {
    const edition = preferences.vanillaEdition()
    const versions = new Set<string>()
    for (const entry of vanilla.releases().entries)
      if (entry.edition === edition && entry.version) versions.add(entry.version)
    for (const entry of vanilla.storage().entries)
      if (entry.area === 'vanilla' && entry.edition === edition && entry.version)
        versions.add(entry.version)
    if (preferences.vanillaVersion()) versions.add(preferences.vanillaVersion())
    return [...versions].map(value => ({ value, label: value }))
  }
  const preferenceField = (id: PreferenceId) => {
    const definition: PreferenceDefinition = APP_PREFERENCES[id]
    return {
      ...definition,
      id,
      get value() {
        return preferences[id]()
      },
      get disabled() {
        return (id === 'vanillaEdition' || id === 'vanillaVersion') && installing()
      },
      get options() {
        if (id === 'defaultBuildProfile')
          return profileChoices(BUILT_IN_PROFILES, preferences.defaultBuildProfile()).map(
            ({ name, description }) => ({ value: name, label: name, description })
          )
        if (id === 'vanillaVersion') return [{ value: '', label: 'Latest' }, ...vanillaVersions()]
        return definition.options
      }
    }
  }
  const preferenceFields = preferenceIds.map(preferenceField)
  const fields = createMemo<SettingsField[]>(() => [
    ...preferenceFields.filter(field => desktop() || !field.desktopOnly),
    ...(desktop() && minecraft?.available() ? machineFields : []),
    ...(shell.hasProject() ? [indentField] : [])
  ])
  const buildProfiles = createMemo(
    () => profileChoices(shell.buildProfiles(), library.workspace.buildProfile()),
    { lazy: true }
  )
  function writePreference(id: PreferenceId, value: SettingsField['value'], reset: boolean) {
    if ((id === 'vanillaEdition' || id === 'vanillaVersion') && installing()) return
    if (id === 'vanillaEdition' && value !== preferenceSnapshot().vanillaEdition)
      updatePreference('vanillaVersion', '')
    if (reset) resetPreference(id)
    else updatePreference(id, value)
  }
  function change(id: string, value: SettingsField['value'] | null) {
    if (id === PROJECT_INDENT) {
      const indent = value === 'tab' ? undefined : Number(value)
      void configEdit(() =>
        shell.editProjectConfig(source =>
          editJsonc(source, file => setJsoncPath(file, ['salp', 'format', 'indent'], indent))!
        )
      ).then(error => setIndentError(error))
      return
    }
    const row = MACHINE_ROWS.find(candidate => candidate.id === id)
    if (row && minecraft) {
      if (value === 'choose') void minecraft.chooseFolder(row.edition)
      else if (value === 'auto' || value === 'off')
        void minecraft.choose(value, undefined, row.edition)
      return
    }
    if (isPreference(id)) writePreference(id, value ?? APP_PREFERENCES[id].default, false)
  }
  return {
    open: shell.dialogs.settingsOpen,
    /** Page to show when the window opens. */
    initialSection: shell.dialogs.settingsSection,
    close: () => {
      shell.dialogs.closeSettings()
    },
    /** Pages in navigation order; `categories` group them in the sidebar. */
    sections,
    categories: IDE_SETTINGS_CATEGORIES,
    editors: catalog,
    registeredActions() {
      void editor.documents.tabState.revision()
      return shell.appActions.registry.list()
    },
    fields,
    change,
    reset(id: string) {
      if (MACHINE_ROWS.some(row => row.id === id)) change(id, 'auto')
      else if (isPreference(id)) writePreference(id, APP_PREFERENCES[id].default, true)
    },
    hasProject: shell.hasProject,
    themes: shell.extensions.themeOptions,
    globalThemes: shell.extensions.globalThemes,
    workspaceThemes: shell.extensions.workspaceThemes,
    setTheme: shell.extensions.setTheme,
    colorMode: () => colorMode.preference,
    setColorMode(value: string) {
      if (['system', 'light', 'dark'].includes(value)) colorMode.preference = value
    },
    buildProfile: library.workspace.buildProfile,
    buildProfiles,
    setBuildProfile: (name: string) => {
      // A failed switch is reported by the workspace error.
      shell.selectProfile(name).catch(() => {})
    },
    /** Every profile in full, for the profile editor. */
    profiles: shell.buildProfiles,
    /** Whether Build downloads an export instead of building into a target. */
    buildDownloads: () => !desktop(),
    /** The open project's pack ids. */
    packs: shell.packIds,
    /** What builds of the open project reload; null where they can't. */
    reloadPolicy: () => page.liveReload.status()?.policy ?? null,
    /** Why the reload policy couldn't be saved or live reload couldn't start. */
    reloadError: page.liveReload.error,
    setReloadPolicy: page.liveReload.setPolicy,
    /** Null when this host cannot run one. */
    server: () => (server.available ? server : null),
    /** The current profile's `server` section, which overrides the server's settings at start. */
    serverPin: () => {
      const profile = library.workspace.buildProfile()
      const pin = serverPin(findProfile(shell.buildProfiles(), profile))
      return pin ? { profile, ...pin } : null
    },
    vanilla,
    /** The desktop updater; absent in the browser. */
    updater: () => (desktop() ? nativeUpdater() : undefined),
    updateChannel: preferences.updateChannel,
    /** Default editor per Minecraft file type under the current workflow. */
    editorDefaults: editorRows,
    /** The first-run workflow choice is still outstanding. */
    workflowPending: () => !editorDefaults.onboarded(),
    clearEditorPanelCache: () => editorPanelLayoutCache().clear(),
    /** Sets one file type's editor; leaves a preset for Custom while keeping the other rows. */
    setEditorDefault(categoryId: string, editor: string) {
      const workflow = preferenceSnapshot().editorWorkflow
      // Leaving a preset keeps what it chose for every other file type.
      const base =
        workflow === 'custom'
          ? editorDefaults.snapshot()
          : Object.fromEntries(
              catalog.categories.map(entry => [entry.id, selectedEditor(entry, workflow, {})])
            )
      editorDefaults.replace({ ...base, [categoryId]: editor })
      if (workflow !== 'custom') updatePreference('editorWorkflow', 'custom')
    },
    /** First-run workflow choice; Custom continues in Settings. */
    chooseWorkflow(workflow: string) {
      const choice = APP_PREFERENCES.editorWorkflow.options.find(
        option => option.value === workflow
      )
      if (!choice) return
      updatePreference('editorWorkflow', choice.value)
      editorDefaults.markOnboarded()
      if (workflow === 'custom') {
        shell.dialogs.showSettings('editors')
      }
    },
    profileEdits: {
      /** Save `draft`, which was named `previous`; resolves to the error, or null. */
      save: (draft: ProfileDraft, previous: string | null) =>
        configEdit(async () => {
          await shell.editProjectConfig((source, config) =>
            writeProfile(source, config, draft, previous)
          )
          const name = draft.name.trim()
          // The open project follows its profile through a rename.
          if (
            previous !== null &&
            previous !== name &&
            library.workspace.buildProfile() === previous
          )
            await shell.selectProfile(name)
        }),
      /** The profile `draft` would make of the saved `config.json`; null while it can't. */
      preview: async (draft: ProfileDraft, previous: string | null) => {
        try {
          const profiles = await shell.previewProjectConfig((source, config) =>
            writeProfile(source, config, draft, previous)
          )
          return profiles.find(profile => profile.name === draft.name.trim()) ?? null
        } catch {
          // Saving reports what's wrong; names just aren't shown meanwhile.
          return null
        }
      },
      /** Remove a profile from `config.json`; built-in ones return to their defaults. */
      remove: (name: string) =>
        configEdit(async () => {
          // The open project falls back to the default if it built with it.
          await shell.editProjectConfig(source => removeProfile(source, name))
        })
    }
  }
}

async function configEdit(run: () => Promise<void>): Promise<string | null> {
  try {
    await run()
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
