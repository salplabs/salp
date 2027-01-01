import { createProjectLifetime, type ProjectSelection } from '~/utils/projectOperation'
import { trackLifetimes } from './lifetimes'
import { useCloseRequests, type CloseRequestsOptions } from '~/composables/useCloseRequests'
import { useProjectOverlays, type ProjectOverlaysOptions } from '~/composables/useProjectOverlays'
import { useProjectSaves, type ProjectSavesOptions } from '~/composables/useProjectSaves'

type HostCallbacks = Omit<ProjectSavesOptions, 'lifetime'>
export type DocumentServicesOptions = Omit<
  CloseRequestsOptions & ProjectOverlaysOptions,
  'flushOverlays' | keyof HostCallbacks
> &
  Partial<HostCallbacks>

/** What publishes, saves and closes the documents of a project, connected as in the app. */
export function createDocumentServices(options: DocumentServicesOptions) {
  const all = {
    captureFileChangeNotifications: () => async () => {},
    emitAssetChange: () => {},
    scheduleWatchBuild: () => {},
    markProjectIndexDirty: () => {},
    refreshProjectContext: async () => {},
    ...options
  }
  const overlays = useProjectOverlays(all)
  const saves = useProjectSaves(all)
  const closing = useCloseRequests({ ...all, flushOverlays: overlays.flush })
  return { overlays, saves, closing }
}

const newLifetime = trackLifetimes()
type Editor = NonNullable<ReturnType<DocumentServicesOptions['editor']>>

/** The same for tests that only have parts of the documents and of the editor. */
export function createProbedServices({
  workspace,
  editor = null,
  ...options
}: Omit<DocumentServicesOptions, 'lifetime' | 'editor'> & {
  workspace: ProjectSelection
  editor?: Partial<Editor> | null
}) {
  const owner = newLifetime()
  const docs = options.documents
  if (!docs.groupStore) {
    const defaults = {
      groupStore: {
        getTab: (id: string) => docs.tabs().find(tab => tab.id === id),
        listTabs: () => docs.tabs(),
        listGroups: () => []
      },
      tabGroups: { beginClose: () => () => {} },
      tabHost: {
        dirtyCloseFiles: (ids: readonly string[]) =>
          docs
            .tabs()
            .filter(tab => ids.includes(tab.id) && docs.getResource(tab.path)?.snapshot().dirty)
            .map(tab => tab.path)
      }
    }
    Object.assign(docs, { ...defaults, ...docs })
  }
  if (!docs.unsavedWithinNow) Object.assign(docs, { unsavedWithinNow: () => [] })
  if (!docs.activationRevision) Object.assign(docs, { activationRevision: () => 0 })
  if (!docs.subscribeActivation)
    Object.assign(docs, {
      subscribeActivation: (listener: () => void) =>
        workspace.subscribeProjectChange(() => listener())
    })
  const lifetime = createProjectLifetime(workspace, docs)
  const handle: Editor | null = editor && {
    flushTab: async () => {},
    formatForSave: async () => false,
    saveTabs: async () => false,
    discardTabs: async () => false,
    closeFile: async () => {},
    ...editor
  }
  return owner.run(() => createDocumentServices({ lifetime, editor: () => handle, ...options }))
}

/** A document whose state the test sets. */
export function documentProbe(
  initial: Partial<{
    source: string
    revision: number
    sourceConflict: boolean
    dirty: boolean
  }> = {}
) {
  let current = { source: '', revision: 0, sourceConflict: false, dirty: false, ...initial }
  return {
    source: {
      get value() {
        return current.source
      }
    },
    revision: {
      get value() {
        return current.revision
      }
    },
    sourceConflict: {
      get value() {
        return current.sourceConflict
      }
    },
    dirty: {
      get value() {
        return current.dirty
      }
    },
    snapshot: () => current,
    update: (next: Partial<typeof current>) => {
      current = { ...current, ...next }
    }
  }
}
