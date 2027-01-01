import { createSignal } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { FeatureDuplicateRequest, SidebarFeatureDuplicate } from '~/shell/sidebar/sidebarHost'
import { fileTypeDuplicateLabel, isTextFilePath } from '@salplabs/ide-runtime/browser/shell'
import { createCreationDialog } from '~/workbench/creation/creationDialog'
import type { CreatedFeature, FeatureInspection, FeaturePlanner } from '~/project/featurePlanning'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { ProjectOperation } from '~/project/projectOperation'
import type { FeatureDuplicate } from './useFeatureStudio'

/**
 * The Explorer's "Duplicate <Feature>…". The planner inspects the original and writes the copy.
 * Only file types with a `duplicate` entry in their definition offer it.
 */
export function createFeatureDuplicate(options: {
  /** The open project, as a signal. */
  project(): OpenedProject | null
  capture(): ProjectOperation | null
  /** The file type of a project path. */
  fileType(path: string): string | null
  planner: Pick<FeaturePlanner, 'inspect'>
  /** Creates the copy beside the original. Rejects with the reason if nothing was written. */
  duplicate(kind: string, path: string, input: FeatureDuplicate): Promise<CreatedFeature>
  openFile(path: string): Promise<void> | void
  toast: NotificationSink
  created(): void
}): SidebarFeatureDuplicate {
  const dialog = createCreationDialog<FeatureDuplicateRequest, void>({
    ...options,
    // Nothing to load. The planner was loaded to inspect the original.
    load: async () => {},
    failure: () => ({ title: 'Feature creation failed', icon: 'i-lucide-circle-alert' })
  })
  const [inspection, setInspection] = createSignal<
    Partial<Pick<FeatureInspection, 'base' | 'named' | 'suggested'>> & { error?: string }
  >({})
  return {
    ...dialog,
    error: () => dialog.error() ?? inspection().error ?? null,
    original: () => inspection(),
    labelOf: path => fileTypeDuplicateLabel(options.fileType(path)),
    async show(path) {
      const kind = options.fileType(path)
      const label = fileTypeDuplicateLabel(kind)
      const isShown = label && kind && dialog.show({ path, kind, label })
      if (!isShown) return
      setInspection({})
      let found
      try {
        const { base, named, suggested } = await options.planner.inspect({
          kind,
          source: 'project',
          path
        })
        found = { base, named, suggested }
      } catch (cause) {
        found = { error: cause instanceof Error ? cause.message : String(cause) }
      }
      if (isShown()) setInspection(found)
    },
    create: input =>
      dialog.submit(async (_, { request }) => {
        const created = await options.duplicate(request.kind, request.path, input)
        return async () => {
          if (isTextFilePath(created.primaryPath)) await options.openFile(created.primaryPath)
          options.toast.add({
            title: 'Feature created',
            description: `${created.displayName} (${created.identifier}): wrote ${created.files.length} file${created.files.length === 1 ? '' : 's'}.`,
            color: 'success',
            icon: 'i-lucide-file-plus'
          })
        }
      })
  }
}
