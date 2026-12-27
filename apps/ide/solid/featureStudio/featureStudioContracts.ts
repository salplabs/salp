import type {
  CreatedFeature,
  FeatureBase,
  FeatureBaseRef,
  FeatureCreateRequest,
  FeatureInspection,
  FeatureKind,
  FeaturePlan,
  FeaturePlanResult,
  FeatureSource
} from '~/shared/featurePlanning'
import type { ThumbnailContext, ThumbnailDrawers } from '~/shared/preview/featureThumbnails'
import type { VanillaPacksState } from '~/shared/vanillaPacks'
import type { EditorPaneHandle } from '../../app/workbench/editor/editorRegistry'
import type { WindowModel } from '../windows/contracts'

export type FeatureStudioSnapshot = {
  /** Changes when the project changes, so drafts never cross projects. */
  ownerKey: string | null
  /**
   * Changes when the project's storage is activated again, such as after a
   * reopen: pins that could not be read are read again.
   */
  activation?: string | number
  kinds: readonly FeatureKind[]
  /** A create is being written. */
  busy: boolean
  namespace: string
  /** The project index revision: project base lists are valid for one. */
  revision: string | number
  /** Changes when thumbnails were dropped, such as after a file they read changed. */
  thumbnails?: string | number
  /** Whether the settings' vanilla release is installed, and its install task. */
  vanilla: { state: VanillaPacksState; canDownload: boolean }
}

/** "Create Entity…" and similar: show Create Feature on a kind. */
type FeatureStudioOpenRequest = { kind: string | null }

/** A resource a setting can name, such as a loot table, as the setting writes it. */
export type FeatureResourceOption = { value: string; source: FeatureSource }

/** A thumbnail as something an `<img>` shows; the session owns and revokes the URL. */
export type FeatureThumbnailImage = { url: string; pixelated: boolean }

/** The tab's commands: the planner, plus writing, opening and previews. */
export type FeatureStudioCommands = {
  /**
   * Requests to show a kind. A request made before the tab listened is
   * delivered when it subscribes.
   */
  onOpen(listener: (request: FeatureStudioOpenRequest) => void): () => void
  /** Show a project or `__vanilla__` file beside the tab. */
  openFile(path: string): void
  listBases(kind: string, source: FeatureSource, signal: AbortSignal): Promise<FeatureBase[]>
  inspect(base: FeatureBaseRef, signal: AbortSignal): Promise<FeatureInspection>
  /** Validate a draft: issues by field, or a plan with its files and conflicts. */
  plan(request: FeatureCreateRequest, signal: AbortSignal): Promise<FeaturePlanResult>
  /**
   * Write a plan; `overwrite` replaces files that already exist, once
   * confirmed. Rejects with why nothing was written.
   */
  create(plan: FeaturePlan, overwrite?: boolean): Promise<CreatedFeature>
  /** Ask which vanilla release to install, then install it. */
  requestVanillaPacks(): void
  /** Check the installed vanilla packs again. */
  refreshVanillaPacks(): void
  /** A base's thumbnail, or null when it has none. */
  thumbnail?(base: FeatureBase, signal: AbortSignal): Promise<FeatureThumbnailImage | null>
  /** Project and vanilla files of a file type, as pack paths such as `loot_tables/x.json`. */
  resources?(fileType: string, signal: AbortSignal): Promise<FeatureResourceOption[]>
  /** What the live preview reads and draws with; absent without previews. */
  preview?(): { context: ThumbnailContext | null; drawers: ThumbnailDrawers } | null
  copyText(text: string): Promise<void>
  /**
   * The bases pinned in the project `ownerKey` names, stored with it. Rejects
   * when that project is no longer open; absent where projects keep no pins.
   */
  readPins?(ownerKey: string): Promise<FeatureBaseRef[]>
  /**
   * Change that project's pins as they are on disk then (null keeps them),
   * so pins changed outside the IDE are kept; resolves with the pins it holds.
   */
  updatePins?(
    ownerKey: string,
    change: (pins: FeatureBaseRef[]) => FeatureBaseRef[] | null
  ): Promise<FeatureBaseRef[]>
  /**
   * The pane's presentation registers its handle (focus, unsaved draft);
   * the tab's pane adds this. Returns the disconnect.
   */
  connect?(handle: EditorPaneHandle): () => void
}

export type FeatureStudioModel = WindowModel<FeatureStudioSnapshot, FeatureStudioCommands>
