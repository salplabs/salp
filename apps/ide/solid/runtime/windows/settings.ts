import { createMemo, createEffect, createSignal } from '@solidjs/signals'
import { editJsonc, setJsoncPath } from '@salplabs/json-source'
import { CHORD_SEPARATOR } from '@salplabs/ui'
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
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import {
  activeEditorKeybinds,
  configurableEditorCommandMetadata as configurableEditorCommands
} from '~/workbench/codeEditor/editorKeymapMetadata'
import { flattenActionGroups } from '~/workbench/editor/editorActions'
import type { SettingsDependencies } from '../serviceContracts'
import { installPlace, minecraftInstall } from '~/composables/useMinecraftSync'
import type { useColorMode } from '~/composables/useColorMode'
import type { EditorDefaultRow, KeybindDraft, SettingsField } from '../../windows/contracts'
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
import { createVanillaSettings } from './vanillaSettings'
import { nativeUpdater } from '~/composables/useNativeUpdate'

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

export type Settings = ReturnType<typeof createSettings>

/** What the settings window shows and does. */
export function createSettings(
  page: SettingsDependencies,
  colorMode: ReturnType<typeof useColorMode>
) {
  const { shell, library, output, editor } = page
  const preferences = usePreferenceValues()
  const catalog = editorCatalog()
  /** The pages of the editors. The kind of the first editor of a page names it. */
  const editorPages = catalog.definitions
    .filter(
      ({ keybindings }, index, editors) =>
        keybindings && editors.findIndex(editor => editor.keybindings === keybindings) === index
    )
    .map(({ kind, keybindings }) => ({ id: `${kind}-keybinds`, title: keybindings! }))
  const definitions = () => flattenActionGroups(catalog.commands())
  const localCategories = createMemo(
    () =>
      new Set([
        ...editorPages.map(page => page.title),
        ...definitions().map(action => action.category ?? '')
      ])
  )
  // Only while the settings show them: every change of a tab would sort all commands again.
  const registered = createMemo(
    () => {
      trackKeybinds()
      void editor.documents.tabState.revision()
      return shell.ideActions.registry.list()
    },
    { lazy: true }
  )
  const all = createMemo(
    () => new Map([...definitions(), ...registered()].map(action => [action.id, action])),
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
  const sections = createMemo(() => {
    let result = IDE_SETTINGS_SECTIONS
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
    return EDITOR_FILE_CATEGORIES.map((entry): EditorDefaultRow => ({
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
    ...(shell.hasProject() ? [indentField] : [])
  ])
  const buildProfiles = createMemo(
    () => profileChoices(shell.buildProfiles(), library.workspace.buildProfile()),
    { lazy: true }
  )
  const featureKeybinds = [
    { id: EDITOR_KEYBINDS, label: 'Text Editor' },
    ...editorPages.map(({ id, title }) => ({ id, label: title }))
  ]
  function change(id: string, value: unknown) {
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
    if (!(id in IDE_PREFERENCES)) return
    if ((id === 'vanillaEdition' || id === 'vanillaVersion') && installing()) return
    if (id === 'vanillaEdition' && value !== preferences.vanillaEdition())
      updatePreference('vanillaVersion', '')
    const key = id as PreferenceId
    updatePreference(key, value as never)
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
    /** Per-feature keybinding pages, loaded on demand. */
    featureKeybinds,
    fields,
    change,
    reset(id: string) {
      if (MACHINE_ROWS.some(row => row.id === id)) change(id, 'auto')
      else if (id in IDE_PREFERENCES) change(id, IDE_PREFERENCES[id as PreferenceId].default)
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
    /** First-run workflow choice; Custom continues in Settings. */
    chooseWorkflow(workflow: string) {
      if (!['artist', 'balanced', 'coder', 'custom'].includes(workflow)) return
      updatePreference('editorWorkflow', workflow as EditorWorkflow)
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
    },
    keybinds: {
      async load(id: string) {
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
        const title = editorPages.find(page => page.id === id)?.title
        // An editor knows its commands once it has loaded.
        await Promise.all(
          catalog.definitions
            .filter(editor => title && editor.keybindings === title)
            .map(editor => catalog.ensure(editor.kind))
        )
        const actions = title
          ? definitions()
              .filter(entry => entry.category === title)
              .map(entry => all().get(entry.id) ?? entry)
          : registered().filter(entry => !localCategories().has(entry.category ?? ''))
        return {
          title: title ? `${title} keybindings` : 'Keybindings',
          actions: actions.map(entry => action(entry, mac))
        }
      },
      /**
       * Previews what a key event would record for `id`; keyups only update the held modifiers.
       * With `first`, a stroke completes a chord that starts with it.
       */
      draft(event: KeyboardEvent, id?: string, first?: KeybindStroke): KeybindDraft {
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
      /** Saves a draft's shortcut, replacing shortcut `index` or adding one. */
      capture(id: string, bind: ActionKeybind, index?: number) {
        const owner = keybindsOf(id)
        if (!owner) return false
        const next = [...owner.current]
        if (index !== undefined && index < next.length) next[index] = bind
        else next.push(bind)
        setKeybindOverride(owner.storageId, next)
        return true
      },
      /** Removes one shortcut; removing the last leaves the action unbound. */
      remove(id: string, index: number) {
        const owner = keybindsOf(id)
        if (owner)
          setKeybindOverride(
            owner.storageId,
            owner.current.filter((_, position) => position !== index)
          )
      },
      /** Restores the default shortcuts. */
      reset(id: string) {
        const owner = keybindsOf(id)
        if (owner) setKeybindOverride(owner.storageId, null)
      }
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
