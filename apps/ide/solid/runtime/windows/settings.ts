import { createMemo, createEffect, createSignal } from '@solidjs/signals'
import { setJsoncPath } from '@salpland/json-source'
import { CHORD_SEPARATOR } from '@salpland/ui'
import { openDocumentationUrl } from '@salpland/ide-runtime/browser/shell'
import { editorPanelLayoutCache } from '~/workbench/panels/editorPanelLayoutCache'

import {
  IDE_PREFERENCES,
  IDE_SETTINGS_CATEGORIES,
  IDE_SETTINGS_SECTIONS,
  UPDATES_SETTINGS_SECTION,
  updatePreference,
  usePreferenceValues,
  type PreferenceId
} from '~/utils/idePreferences'
import {
  displayKeybindParts,
  hasKeybindOverride,
  heldModifierParts,
  keybindsConflict,
  recordKeybind,
  resolveActionValue,
  resolveKeybinds,
  setKeybindOverride,
  type ActionKeybind,
  type KeybindStroke,
  type IdeAction,
  trackKeybinds
} from '~/utils/actions'
import { isMacPlatform } from '~/utils/keyboard'
import {
  EDITOR_FILE_CATEGORIES,
  editorChoices,
  editorDefaultsStore,
  selectedEditor,
  type EditorWorkflow
} from '~/utils/editorDefaults'
import { ideActionMetadata, ideContributions } from '~/workbench/editor/ideComposition'
import {
  activeEditorKeybinds,
  configurableEditorCommandMetadata as configurableEditorCommands
} from '~/workbench/codeEditor/editorKeymapMetadata'
import { flattenActionGroups } from '~/workbench/editor/editorActions'
import type { SettingsDependencies } from '../serviceContracts'
import { minecraftInstall } from '~/composables/useMinecraftSync'
import type { useColorMode } from '~/composables/useColorMode'
import type {
  KeybindDraft,
  SettingsCommands,
  SettingsField,
  SettingsSnapshot
} from '../../windows/contracts'
import type { ServerOutputSnapshot } from '../../output/contracts'
import { windowModel } from './model'
import {
  BUILT_IN_PROFILES,
  findProfile,
  offeredProfiles,
  profileDescription,
  serverPin,
  type ProfileSummary
} from '~/shared/buildProfiles'
import { removeProfile, writeProfile, type ProfileDraft } from '~/shared/profileEdits'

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
import type { ReloadPolicy } from '@salpland/protocol'
import { useVanillaSettings } from './vanillaSettings'
import { nativeUpdater } from '~/composables/useNativeUpdate'
import { WEB_APP_VERSION } from '~/utils/appInfo'

/** The open project's `salp.format.indent`, kept in its `config.json` rather than preferences. */
const PROJECT_INDENT = 'project.indent'
const EDITOR_KEYBINDS = 'editor-keybinds'
const editorCommand = (id: string) => configurableEditorCommands.find(command => command.id === id)

/** A browser's Build downloads an export: there's no place to ask about or keep up to date. */
const DESKTOP_BUILD_PREFERENCES = new Set<PreferenceId>(['askBuildProfile', 'watchBuilds'])

const SERVER_SECTION = {
  id: 'dedicated-server',
  label: 'Dedicated Server',
  icon: 'i-lucide-server',
  category: 'project',
  description:
    'The local Bedrock Dedicated Server that phones, tablets and consoles on your network join to test this project.',
  groups: []
}

export function useNativeSettings(
  page: SettingsDependencies,
  colorMode: ReturnType<typeof useColorMode>
) {
  const { shell, library, output, editor } = page
  const preferences = usePreferenceValues()
  const contributions = ideContributions()
  const features = contributions
    .listFeatures()
    .flatMap(feature => (feature.settings ? [{ id: feature.id, ...feature.settings }] : []))
  const definitions = () => flattenActionGroups(ideActionMetadata(contributions))
  const localCategories = createMemo(
    () =>
      new Set([
        ...features.map(feature => feature.category),
        ...definitions().map(action => action.category ?? '')
      ])
  )
  // Only while the settings show them: every change of a tab would sort all commands again.
  const live = createMemo(
    () => {
      trackKeybinds()
      void editor.documents.tabState.revision()
      return shell.ideActions.registry.list()
    },
    { lazy: true }
  )
  const all = createMemo(
    () => new Map([...definitions(), ...live()].map(action => [action.id, action])),
    { lazy: true }
  )
  const label = (entry: IdeAction) => String(resolveActionValue(entry.title, entry.id))
  const action = (entry: IdeAction, mac: boolean) => ({
    id: entry.id,
    label: label(entry),
    category: entry.category,
    shortcuts: resolveKeybinds(entry).map(bind => displayKeybindParts(bind, mac)),
    modified: hasKeybindOverride(entry.keybindId ?? entry.id)
  })
  /** Labels of every other IDE action and editor command whose shortcut collides with this one. */
  const conflicts = (bind: ActionKeybind, id?: string) => {
    const owner = id && (all().get(id)?.keybindId ?? id)
    const actions = [...all().values()]
      .filter(
        entry =>
          (entry.keybindId ?? entry.id) !== owner &&
          resolveKeybinds(entry).some(other => keybindsConflict(other, bind))
      )
      .map(label)
    const commands = configurableEditorCommands
      .filter(
        command =>
          command.id !== owner &&
          activeEditorKeybinds(command).some(other => keybindsConflict(other, bind))
      )
      .map(command => command.label)
    return [...new Set([...actions, ...commands])]
  }
  /** Where an action's shortcuts are stored, and the ones in effect now. */
  const keybindsOf = (id: string) => {
    const command = editorCommand(id)
    if (command) return { storageId: id, current: activeEditorKeybinds(command) }
    const entry = all().get(id)
    return entry ? { storageId: entry.keybindId ?? id, current: resolveKeybinds(entry) } : undefined
  }
  const server = output.host.server
  const desktop = () => library.workspace.runtimeKind() === 'tauri'
  const insertAfter = (
    sections: typeof IDE_SETTINGS_SECTIONS,
    id: string,
    section: (typeof IDE_SETTINGS_SECTIONS)[number]
  ) => {
    const index = sections.findIndex(candidate => candidate.id === id)
    return [...sections.slice(0, index + 1), section, ...sections.slice(index + 1)]
  }
  const sections = () => {
    let result = IDE_SETTINGS_SECTIONS
    if (desktop()) result = insertAfter(result, 'keybinds', UPDATES_SETTINGS_SECTION)
    if (server.available) result = insertAfter(result, 'worlds', SERVER_SECTION)
    return result
  }
  const serverState: ServerOutputSnapshot = {
    available: true,
    get status() {
      return server.status
    },
    get settings() {
      return server.settings
    },
    get versions() {
      return server.versions
    },
    log: [],
    get pending() {
      return server.pending
    },
    get error() {
      return server.error
    },
    get pin() {
      const profile = library.workspace.buildProfile()
      const pin = serverPin(findProfile(shell.buildProfiles(), profile))
      return pin ? { profile, ...pin } : null
    }
  }
  const updatesOf = (updater: NonNullable<ReturnType<typeof nativeUpdater>>) => ({
    currentVersion: WEB_APP_VERSION,
    get channel() {
      return preferences.updateChannel()
    },
    get phase() {
      return updater.state().phase
    },
    get checking() {
      return updater.state().checking
    },
    get update() {
      return updater.state().update
    },
    get progress() {
      return updater.state().progress
    },
    get error() {
      return updater.state().error
    }
  })
  const updates = createMemo(() => {
    const updater = nativeUpdater()
    return desktop() && updater ? updatesOf(updater) : undefined
  })
  const vanilla = useVanillaSettings(undefined, undefined, () => {
    const opened = library.workspace.project()
    return opened?.origin === 'native' ? opened.locationKey : undefined
  })
  createEffect(
    () => shell.settingsOpen && shell.settingsSection?.split('#')[0] === 'vanilla',
    open => {
      if (open) {
        vanilla.commands.loadReleases()
        vanilla.commands.loadStorage(['vanilla'])
      }
    }
  )
  const editorDefaults = editorDefaultsStore()
  // The rows of a list stay the same objects, so a change never takes the focus from a control.
  const editorRows = createMemo(() => {
    const openers = contributions.listFileOpeners()
    return EDITOR_FILE_CATEGORIES.map(entry => ({
      id: entry.id,
      label: entry.label,
      icon: entry.icon,
      get value() {
        return selectedEditor(entry, preferences.editorWorkflow(), editorDefaults.overrides())
      },
      options: editorChoices(entry, openers)
    })).filter(row => row.options.length > 1)
  })
  const minecraft = shell.minecraftSync
  /** This computer's Minecraft and Preview rows, kept in `machine_v1.json` rather than preferences. */
  const machineField = ({ id, edition, label, setting }: (typeof MACHINE_ROWS)[number]) => {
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
      kind: 'select' as const,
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
            description: found()?.comMojang ?? 'Not found on this computer'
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
  const indentError = createSignal<string | null>(null)
  const indentField = {
    id: PROJECT_INDENT,
    section: 'editor',
    group: 'formatting',
    kind: 'select' as const,
    label: 'Indent with',
    description:
      'For this project, in the editor and salp fmt. Saved as salp.format.indent in config.json. With tabs, everyone can choose how wide they look.',
    keywords: 'tabs spaces indentation tab size accessibility format fmt',
    get value() {
      const spaces = shell.indentSpaces()
      return spaces === null ? 'tab' : String(spaces)
    },
    get error() {
      return indentError[0]() ?? undefined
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
  const installing = () => vanilla.snapshot().packs.state.install.kind === 'running'
  const vanillaVersions = () => {
    const { releases, storage } = vanilla.snapshot()
    const edition = preferences.vanillaEdition()
    const versions = new Set<string>()
    for (const entry of releases.entries)
      if (entry.edition === edition && entry.version) versions.add(entry.version)
    for (const entry of storage.entries)
      if (entry.area === 'vanilla' && entry.edition === edition && entry.version)
        versions.add(entry.version)
    if (preferences.vanillaVersion()) versions.add(preferences.vanillaVersion())
    return [...versions].map(value => ({ value, label: value }))
  }
  const preferenceField = (id: PreferenceId): SettingsField => {
    const definition: Omit<SettingsField, 'id' | 'value'> = IDE_PREFERENCES[id]
    return {
      ...definition,
      id,
      get value() {
        return preferences[id]() as SettingsField['value']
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
  const preferenceFields = (Object.keys(IDE_PREFERENCES) as PreferenceId[]).map(preferenceField)
  const fields = createMemo(() => [
    ...preferenceFields.filter(
      ({ id, section }) =>
        desktop() ||
        (section !== UPDATES_SETTINGS_SECTION.id &&
          !DESKTOP_BUILD_PREFERENCES.has(id as PreferenceId))
    ),
    ...(desktop() && minecraft?.available() ? machineFields : []),
    ...(shell.hasProject ? [indentField] : [])
  ])
  const sectionList = createMemo(sections)
  const buildProfiles = createMemo(
    () => profileChoices(shell.buildProfiles(), library.workspace.buildProfile()),
    { lazy: true }
  )
  const featureKeybinds = [
    { id: EDITOR_KEYBINDS, label: 'Text Editor' },
    ...features.map(feature => ({ id: `${feature.id}-keybinds`, label: feature.label }))
  ]
  const state: SettingsSnapshot = {
    get open() {
      return shell.settingsOpen
    },
    get hasProject() {
      return shell.hasProject
    },
    get colorMode() {
      return colorMode.preference
    },
    get buildProfile() {
      return library.workspace.buildProfile()
    },
    get buildProfiles() {
      return buildProfiles()
    },
    get profiles() {
      return shell.buildProfiles()
    },
    get buildDownloads() {
      return !desktop()
    },
    get packs() {
      return shell.packIds()
    },
    get sections() {
      return sectionList()
    },
    categories: IDE_SETTINGS_CATEGORIES,
    featureKeybinds,
    get initialSection() {
      return shell.settingsSection
    },
    get reloadPolicy() {
      return page.liveReload.status()?.policy ?? null
    },
    get reloadError() {
      return page.liveReload.error()
    },
    get server() {
      return server.available ? serverState : null
    },
    get vanilla() {
      return vanilla.snapshot()
    },
    get updates() {
      return updates()
    },
    get editorDefaults() {
      return editorRows()
    },
    get workflowPending() {
      return !editorDefaults.onboarded()
    },
    get fields() {
      return fields()
    },
    get themes() {
      return shell.extensions.themeOptions()
    },
    get globalThemes() {
      return shell.extensions.globalThemes[0]()
    },
    get workspaceThemes() {
      return shell.extensions.workspaceThemes[0]()
    }
  }
  const serverCommands: SettingsCommands['server'] = {
    updateSettings: settings => {
      if (server.available) server.updateSettings(settings)
    },
    loadVersions: edition => {
      if (server.available) server.loadVersions(edition)
    },
    openLocalNetworkSettings: () => server.openLocalNetworkSettings(),
    manageWorlds: () => {
      if (!server.available) return
      shell.settingsOpen = false
      shell.settingsSection = null
      server.manageWorlds()
    }
  }
  const updateCommands: SettingsCommands['updates'] = {
    check: () => void nativeUpdater()?.check(preferences.updateChannel()),
    download: () => void nativeUpdater()?.download(),
    installVersion: version => void nativeUpdater()?.installVersion(version),
    openReleases: () =>
      void openDocumentationUrl('https://github.com/salpland/salp/releases').catch(cause =>
        console.error('[salp] Could not open releases.', cause)
      ),
    restart: () => void nativeUpdater()?.restart()
  }
  function preference(id: string, value: unknown) {
    if (id === PROJECT_INDENT) {
      const indent = value === 'tab' ? undefined : Number(value)
      void configEdit(() =>
        shell.editProjectConfig(source =>
          setJsoncPath(source, ['salp', 'format', 'indent'], indent)
        )
      ).then(error => indentError[1](error))
      return
    }
    const row = MACHINE_ROWS.find(candidate => candidate.id === id)
    if (row && minecraft) {
      if (value === 'choose') void minecraft.chooseFolder(row.edition)
      else if (value === 'auto' || value === 'off')
        void minecraft.choose(value, undefined, row.edition)
      return
    }
    if (!(id in IDE_PREFERENCES)) return
    if ((id === 'vanillaEdition' || id === 'vanillaVersion') && installing()) return
    if (id === 'vanillaEdition' && value !== preferences.vanillaEdition())
      updatePreference('vanillaVersion', '')
    const key = id as PreferenceId
    updatePreference(key, value as never)
  }
  return windowModel(state, {
    updates: updateCommands,
    close: () => {
      shell.settingsOpen = false
      shell.settingsSection = null
    },
    clearEditorPanelCache: () => editorPanelLayoutCache().clear(),
    preference,
    editorDefault(categoryId: string, editor: string) {
      const workflow = preferences.editorWorkflow()
      // Leaving a preset keeps what it chose for every other file type.
      const base =
        workflow === 'custom'
          ? editorDefaults.snapshot()
          : Object.fromEntries(
              EDITOR_FILE_CATEGORIES.map(entry => [entry.id, selectedEditor(entry, workflow, {})])
            )
      editorDefaults.replace({ ...base, [categoryId]: editor })
      if (workflow !== 'custom') updatePreference('editorWorkflow', 'custom')
    },
    chooseWorkflow(workflow: string) {
      if (!['artist', 'balanced', 'coder', 'custom'].includes(workflow)) return
      updatePreference('editorWorkflow', workflow as EditorWorkflow)
      editorDefaults.markOnboarded()
      if (workflow === 'custom') {
        shell.settingsSection = 'editors'
        shell.settingsOpen = true
      }
    },
    resetPreference(id: string) {
      if (MACHINE_ROWS.some(row => row.id === id)) preference(id, 'auto')
      else if (id in IDE_PREFERENCES) preference(id, IDE_PREFERENCES[id as PreferenceId].default)
    },
    colorMode(value: string) {
      if (['system', 'light', 'dark'].includes(value)) colorMode.preference = value
    },
    buildProfile: (name: string) => {
      // A failed switch is reported by the workspace error.
      shell.selectProfile(name).catch(() => {})
    },
    reloadPolicy: (policy: ReloadPolicy) => page.liveReload.setPolicy(policy),
    profiles: {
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
      remove: (name: string) =>
        configEdit(async () => {
          // The open project falls back to the default if it built with it.
          await shell.editProjectConfig(source => removeProfile(source, name))
        })
    },
    theme: (scope: 'global' | 'workspace', mode: 'light' | 'dark', key: string | null) =>
      shell.extensions.setTheme(scope, mode, key),
    async loadKeybindPage(id: string) {
      const mac = isMacPlatform()
      if (id === EDITOR_KEYBINDS) {
        return {
          title: 'Text Editor keybindings',
          actions: configurableEditorCommands.map(command => ({
            id: command.id,
            label: command.label,
            category: 'Text Editor',
            shortcuts: activeEditorKeybinds(command).map(bind => displayKeybindParts(bind, mac)),
            modified: hasKeybindOverride(command.id)
          }))
        }
      }
      const feature = features.find(item => `${item.id}-keybinds` === id)
      if (feature) await contributions.loadFeature(feature.id)
      const actions = feature
        ? definitions()
            .filter(entry => entry.category === feature.category)
            .map(entry => all().get(entry.id) ?? entry)
        : live().filter(entry => !localCategories().has(entry.category ?? ''))
      return {
        title: feature ? `${feature.label} keybindings` : 'Keybindings',
        actions: actions.map(entry => action(entry, mac))
      }
    },
    draftKeybind(event: KeyboardEvent, id?: string, first?: KeybindStroke): KeybindDraft {
      const mac = isMacPlatform()
      if (mac ? event.ctrlKey : event.metaKey) {
        return {
          keys: [
            ...(first ? [...displayKeybindParts(first, mac), CHORD_SEPARATOR] : []),
            mac ? '⌃' : 'Win',
            ...heldModifierParts(event, mac)
          ],
          complete: false,
          bind: first,
          conflicts: [],
          problem: mac
            ? 'Control shortcuts are not supported; use ⌘ instead.'
            : 'Windows key shortcuts are not supported.'
        }
      }
      const draft = recordKeybind(event, first, mac)
      return {
        ...draft,
        conflicts: draft.complete && draft.bind ? conflicts(draft.bind, id) : []
      }
    },
    capture(id: string, bind: ActionKeybind, index?: number) {
      const owner = keybindsOf(id)
      if (!owner) return false
      const next = [...owner.current]
      if (index !== undefined && index < next.length) next[index] = bind
      else next.push(bind)
      setKeybindOverride(owner.storageId, next)
      return true
    },
    removeKeybind(id: string, index: number) {
      const owner = keybindsOf(id)
      if (owner)
        setKeybindOverride(
          owner.storageId,
          owner.current.filter((_, position) => position !== index)
        )
    },
    server: serverCommands,
    vanilla: vanilla.commands,
    resetKeybind(id: string) {
      const owner = keybindsOf(id)
      if (owner) setKeybindOverride(owner.storageId, null)
    }
  })
}

async function configEdit(run: () => Promise<void>): Promise<string | null> {
  try {
    await run()
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
