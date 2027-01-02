import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { FeatureBaseRef, FeatureSource } from '~/project/featurePlanning'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import type { ThumbnailContext, ThumbnailDrawers } from '~/workbench/preview/featureThumbnails'
import type { FeatureStudioServices } from './useFeatureStudio'

/** A resource a setting can name, such as a loot table, as the setting writes it. */
export type FeatureResourceOption = { value: string; source: FeatureSource }

/** A thumbnail as something an `<img>` shows; the session owns and revokes the URL. */
export type FeatureThumbnailImage = { url: string; pixelated: boolean }

export type FeatureStudioDependencies = {
  library: { readonly workspace: Pick<ReturnType<typeof useProjectWorkspace>, 'project'> }
  featureStudio: {
    /** Requests to show a kind; one made before the tab listens waits for it. */
    onOpen(listener: (request: { kind: string | null }) => void): () => void
    readonly creating: boolean
    /** Show a project or `__vanilla__` file beside the tab. */
    openFile(path: string): Promise<unknown> | unknown
    readonly studio: FeatureStudioServices
    created(): void
    readonly preview?: {
      context(): ThumbnailContext | null
      drawers: ThumbnailDrawers
    }
    indexRevision(): string | number
    listFiles(project: OpenedProject): Promise<string[]>
    fileType(path: string): string | null
    project(): OpenedProject | null
    packRoots(): Readonly<Record<string, string>>
    /** Pinned bases, stored with the project an id names. */
    readonly pins?: {
      read(projectId: string): Promise<FeatureBaseRef[]>
      /** Change them as they are on disk; resolves with the pins it then holds. */
      update(
        projectId: string,
        change: (pins: FeatureBaseRef[]) => FeatureBaseRef[] | null
      ): Promise<FeatureBaseRef[]>
      /** Changes when the project's storage is activated again. */
      activation(): string | number
    }
  }
}
