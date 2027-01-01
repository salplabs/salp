import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import type { SourcePosition } from '../../app/workbench/editor/editorRegistry'
import type { ProfileSummary } from '~/shared/buildProfiles'
import type { MinecraftSyncController } from '~/composables/useMinecraftSync'
import type { Accessor, Setter } from '@solidjs/signals'
import type { FileIconAppearance, ThemeDocument } from '@salplabs/ide-runtime/protocol'
import type { CommandBarMode, CommandBarSymbol } from '~/components/commandBarItems'
import type { PanelHost } from '~/components/panel/panelHost'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import type { ExtensionHost } from '~/composables/useIdeExtensions'
import type { IdeAppActionsOptions } from '~/composables/useIdeAppActions'
import type { useProjectWorkspace } from '~/composables/useProjectWorkspace'
import type { useWorkspaceRecovery } from '~/composables/useWorkspaceRecovery'
import type { useOpenedFileServices } from '~/composables/useOpenedFileServices'
import type { useIdeFileIntake } from '~/composables/useIdeFileIntake'
import type { useLanguageService } from '~/composables/useLanguageService'
import type { useEditorPrefs } from '~/composables/useEditorPrefs'
import type { useIdePrefs } from '~/composables/useIdePrefs'
import type { useIdePanels } from '~/composables/useIdePanels'
import type { SidebarHost } from '~/shared/sidebarHost'
import type { ActionRegistry } from '~/utils/actions'
import type { CreateProjectResult, LibraryCreateRequest } from '~/utils/libraryTypes'
import type { FooterHint } from '~/workbench/panels/footerHints'
import type { EditorGroupActions } from '~/workbench/editor/useSalpEditorGroup'
import type {
  EditorCommands,
  EditorWorkspaceActions,
  SalpEditorWorkspaceInput
} from '~/workbench/editor/useSalpEditorWorkspace'
import type { ProjectPackIcon } from '~/composables/useProjectPackIcons'
import type { createLayoutDialogs } from '~/session/layout'
import type { ExportFormat } from '@salplabs/ide-runtime/protocol'
import type { TemplateExportTarget, WorldDiscoveryStatus } from '~/utils/templateExport'

// These types list only what their consumers use, so that they don't depend on the inferred type of
// the whole session.
type Dialogs = ReturnType<typeof createLayoutDialogs>
type ProjectWorkspace = ReturnType<typeof useProjectWorkspace>
type ActionRegistryOwner = { readonly registry: ActionRegistry }

export type ApplicationDependencies = {
  editor: {
    readonly colorMode: 'light' | 'dark'
    readonly theme: ThemeDocument | null
  }
}
export type UiExtensionDependencies = {
  editor?: {
    readonly readonlyResources: ReturnType<
      typeof import('~/composables/useVanillaResources').useVanillaResources
    >['host']
    readonly featureGroups?: import('@salplabs/ide-extension-api').FeatureGroupHost
    readonly references?: import('@salplabs/ide-extension-api').FileReferenceHost
    readonly extensionTabs?: import('@salplabs/ide-extension-api').ExtensionTabHost
    readonly projectFiles?: import('@salplabs/ide-extension-api').ProjectFileHost
  }
  shell: {
    dialogs: Pick<Dialogs, 'showSettings'>
    readonly hasProject: Accessor<boolean>
    readonly ideActions: ActionRegistryOwner
    readonly panels: Pick<ReturnType<typeof useIdePanels>, 'hideSidebar'>
  }
  sidebar: { readonly host: Pick<SidebarHost, 'showPane'> }
}
export type LibraryDependencies = {
  library: {
    readonly workspace: Pick<
      ProjectWorkspace,
      | 'hub'
      | 'catalogProjects'
      | 'libraries'
      | 'project'
      | 'scaffoldCatalog'
      | 'catalogBusy'
      | 'catalogLabel'
      | 'loading'
      | 'error'
      | 'openFolder'
      | 'linkLibrary'
      | 'toggleFavorite'
      | 'renameInCatalog'
      | 'locateProject'
      | 'unlinkLibrary'
      | 'ensureScaffoldCatalog'
    >
    readonly visible: Accessor<boolean>
    readonly icons: Accessor<Record<string, ProjectPackIcon>>
    readonly createRequest: Accessor<number>
    consumeCreateRequest(request: number): void
    openRecent(id: string): unknown
    remove(id: string, deleteFiles: boolean): unknown
    create(request: LibraryCreateRequest): Promise<CreateProjectResult>
  }
  files: { readonly intake: Pick<ReturnType<typeof useIdeFileIntake>, 'pick'> }
  shell: Pick<IdeAppActionsOptions, 'withDirtyGuard'>
}
export type SettingsDependencies = {
  shell: {
    dialogs: Pick<Dialogs, 'settingsOpen' | 'settingsSection' | 'closeSettings' | 'showSettings'>
    readonly hasProject: Accessor<boolean>
    readonly ideActions: ActionRegistryOwner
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
    readonly workspace: Pick<ProjectWorkspace, 'buildProfile' | 'runtimeKind' | 'project'>
  }
  liveReload: Pick<DeviceDependencies['liveReload'], 'status' | 'error' | 'setPolicy'>
  output: {
    readonly host: Pick<PanelHost, 'server'>
  }
  editor: { readonly documents: Pick<IdeDocuments, 'tabState'> }
}
export type ExportInput = {
  format: ExportFormat
  /** Selected pack ids for `.mcaddon` and `.mcpack`. Omit to use the profile selection. */
  packs?: string[]
  world?: TemplateExportTarget
  /** A channel other than the profile's. */
  channel?: string
  /** Export what the live session builds, on its profile's channel. */
  development: boolean
}
export type ExportDependencies = {
  exportDialog: {
    open: boolean
    readonly busy: boolean
    readonly error: string | null
    /** Pack ids from `config.json`, in order. */
    readonly packs: readonly string[]
    readonly worlds: readonly TemplateExportTarget[]
    readonly worldDiscovery: WorldDiscoveryStatus
    /**
     * The channel each source exports each format on unless another is entered;
     * null keeps the UUIDs and versions in the manifests.
     */
    readonly channels: Record<'release' | 'development', Record<ExportFormat, string | null>>
    run(input: ExportInput): Promise<unknown>
  }
}
export type AboutDependencies = {
  shell: {
    dialogs: Pick<Dialogs, 'aboutOpen' | 'closeAbout'>
    openLicenses(version?: string): Promise<void>
  }
  library: { readonly workspace: Pick<ProjectWorkspace, 'runtimeKind'> }
}
export type DeviceDependencies = {
  deviceLink: Pick<
    ReturnType<typeof import('~/composables/useDeviceLink').useDeviceLink>,
    'open' | 'busy' | 'error' | 'status' | 'close' | 'stop'
  >
  liveReload: Omit<
    ReturnType<typeof import('~/composables/useLiveReload').useLiveReload>,
    'available' | 'show' | 'checkSetup'
  >
  buildMethod: Pick<
    ReturnType<typeof import('~/composables/useBuildMethod').useBuildMethod>,
    'choosing' | 'choose' | 'cancel'
  >
  shell: { readonly minecraftSync: Pick<MinecraftSyncController, 'games'> }
}
export type FeatureStudioDependencies = {
  library: { readonly workspace: Pick<ProjectWorkspace, 'project'> }
  featureStudio: {
    /** Requests to show a kind; one made before the tab listens waits for it. */
    onOpen(listener: (request: { kind: string | null }) => void): () => void
    readonly creating: boolean
    /** Show a project or `__vanilla__` file beside the tab. */
    openFile(path: string): Promise<unknown> | unknown
    readonly studio: import('~/features/featureStudio/useFeatureStudio').IdeFeatureStudio
    created(): void
    readonly preview?: {
      context(): import('~/shared/preview/featureThumbnails').ThumbnailContext | null
      drawers: import('~/shared/preview/featureThumbnails').ThumbnailDrawers
    }
    indexRevision(): string | number
    listFiles(project: import('@salplabs/ide-runtime/protocol').OpenedProject): Promise<string[]>
    fileType(path: string): string | null
    project(): import('@salplabs/ide-runtime/protocol').OpenedProject | null
    packRoots(): Readonly<Record<string, string>>
    /** Pinned bases, stored with the project an id names. */
    readonly pins?: {
      read(projectId: string): Promise<import('~/shared/featurePlanning').FeatureBaseRef[]>
      /** Change them as they are on disk; resolves with the pins it then holds. */
      update(
        projectId: string,
        change: (
          pins: import('~/shared/featurePlanning').FeatureBaseRef[]
        ) => import('~/shared/featurePlanning').FeatureBaseRef[] | null
      ): Promise<import('~/shared/featurePlanning').FeatureBaseRef[]>
      /** Changes when the project's storage is activated again. */
      activation(): string | number
    }
  }
}
export type NoticeDependencies = {
  library: {
    readonly workspace: Pick<ProjectWorkspace, 'project'>
    readonly recovery: Pick<
      ReturnType<typeof useWorkspaceRecovery>,
      | 'retainedPaths'
      | 'conflictPaths'
      | 'error'
      | 'busy'
      | 'conflictChoices'
      | 'resolveConflict'
      | 'retry'
      | 'download'
      | 'discardRetained'
    >
  }
  files: {
    readonly conflicts: Pick<
      ReturnType<typeof useOpenedFileServices>['conflicts'],
      'choices' | 'error' | 'busy' | 'resolve'
    >
  }
  editor: {
    readonly documents: Pick<IdeDocuments, 'activationRevision'> & {
      readonly resources: Pick<IdeDocuments['resources'], 'forPath'>
    }
  }
  shell: { readonly hasProject: Accessor<boolean> }
}
export type CommandBarDependencies = {
  shell: {
    readonly hasProject: Accessor<boolean>
    readonly dirtyCount: Accessor<number>
    readonly ideActions: ActionRegistryOwner & { run(id: string): unknown }
    actionContext(): { readonly actionRevision?: number }
  }
  command: {
    open: Accessor<boolean>
    mode: Accessor<CommandBarMode>
    setOpen(value: boolean): void
    setMode(value: CommandBarMode): void
    readonly featureGroups: Accessor<readonly import('~/shared/featureGroups').FeatureGroupView[]>
    readonly featureGroupsReady: Accessor<boolean>
    readonly featureGroupsRevision: Accessor<string>
    readonly featureGroupsLoading: Accessor<boolean>
    readonly featureGroupsError: Accessor<string | null>
    refreshFeatureGroups(): unknown
    openFeatureGroup(key: string, path: string): unknown
    readonly commandFiles: Accessor<readonly string[]>
    readonly commandFilesLoading: Accessor<boolean>
    readonly commandSymbols: Accessor<CommandBarSymbol[]>
    readonly commandSymbolsLoading: Accessor<boolean>
    readonly workspaceSymbols: Accessor<CommandBarSymbol[]>
    readonly workspaceSymbolsLoading: Accessor<boolean>
    resolveProjectFileIcon(path: string): FileIconAppearance
    searchWorkspaceSymbols(query: string): unknown
    openFile(path: string): unknown
    openCommandSymbol(symbol: CommandBarSymbol): unknown
  }
}
export type EditorWorkspaceDependencies = {
  readonly setEditor: Setter<EditorCommands | null>
  editor: {
    readonly documents: IdeDocuments
    readonly prefs: Pick<ReturnType<typeof useEditorPrefs>, 'fontSize' | 'tabSize'> & {
      /** Spaces per level of the project's files; null for tabs. */
      readonly indentSpaces: Accessor<number | null>
    }
    readonly idePrefs: Pick<
      ReturnType<typeof useIdePrefs>,
      'formatOnSaveJson' | 'formatOnSaveJsonc' | 'formatOnSaveMcfunction' | 'formatOnSaveScript'
    >
    readonly language: Pick<ReturnType<typeof useLanguageService>, 'client' | 'connection'>
    readonly toFileUri: Exclude<SalpEditorWorkspaceInput['toFileUri'], undefined>
    readonly contexts: Exclude<SalpEditorWorkspaceInput['editorContexts'], undefined>
    readonly resourceServices: SalpEditorWorkspaceInput['projectResourceServices']
    readonly saveText: SalpEditorWorkspaceInput['saveText']
    readonly saveBytes: SalpEditorWorkspaceInput['saveBytes']
    readonly readExternalText: SalpEditorWorkspaceInput['readExternalText']
    readonly readExternalBytes: SalpEditorWorkspaceInput['readExternalBytes']
    readonly listFiles: SalpEditorWorkspaceInput['listProjectFiles']
    readonly webRoot: SalpEditorWorkspaceInput['webProjectRoot']
    onOverlay(payload: {
      path: string
      source: DraftSource
      dirty: boolean
    }): ReturnType<NonNullable<SalpEditorWorkspaceInput['publishOverlay']>>
    onImageOverlay(payload: {
      path: string
      bytes: Uint8Array
      dirty: boolean
    }): ReturnType<NonNullable<SalpEditorWorkspaceInput['publishBinaryOverlay']>>
    readonly requestClose: EditorWorkspaceActions['requestClose']
    readonly requestCloseMany: EditorWorkspaceActions['requestCloseMany']
    readonly openPath: EditorWorkspaceActions['openPath']
    readonly selectTab?: (select: () => void, reason?: 'select' | 'focus') => void
    readonly preservesFocus?: () => boolean
    openSource(path: string, options?: { preview?: boolean; position?: SourcePosition }): unknown
    readonly openWith: EditorGroupActions['openWith']
    readonly revealPath: EditorGroupActions['revealPath']
  }
  command: {
    readonly resolveProjectFileIcon: NonNullable<SalpEditorWorkspaceInput['resolveFileIcon']>
  }
  status: {
    cursor: Parameters<EditorWorkspaceActions['updateCursor']>[0] | null
    setHints(hints: FooterHint[]): void
  }
  runtime: Pick<
    SalpEditorWorkspaceInput,
    'parseMcstructure' | 'assembleJigsawPreview' | 'openMcstructureSession'
  >
  library?: { readonly workspace?: Pick<ProjectWorkspace, 'subscribeProjectChange'> }
}
