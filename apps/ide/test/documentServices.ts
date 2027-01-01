import { createProjectLifetime, type ProjectSelection } from '~/utils/projectOperation'
import { trackLifetimes } from './lifetimes'
import { createClosing, type ClosingOptions } from '~/files/closing'
import { useProjectOverlays, type ProjectOverlaysOptions } from '~/files/useProjectOverlays'
import { useProjectSaves, type ProjectSavesOptions } from '~/files/useProjectSaves'
import { useToast } from '~/shell/useToast'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'

type HostCallbacks = Omit<ProjectSavesOptions, 'lifetime'>
type Editor = NonNullable<ReturnType<ClosingOptions['editor']>>
export type DocumentServicesOptions = Omit<
  ClosingOptions & ProjectOverlaysOptions,
  'editor' | 'flushOverlays' | 'recovery' | 'toast' | 'workspace' | keyof HostCallbacks
> &
  Partial<HostCallbacks> & {
    editor: () => Partial<EditorCommands> | null
    recovery?: Partial<ClosingOptions['recovery']>
  }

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
  const closing = createClosing({
    lifetime: options.lifetime,
    documents: options.documents,
    workspace: { projectNow: () => null, onFolderMissing() {}, onReplace() {} },
    editor: () => editorWith(options.editor()),
    recovery: {
      checkpoint: async () => {},
      discard: async () => {},
      resumeDiscarded: async () => {},
      storeNow: async () => {},
      ...options.recovery
    },
    flushOverlays: overlays.flush,
    toast: useToast()
  })
  return { overlays, saves, closing }
}

const editorWith = (commands: Partial<EditorCommands> | null): Editor | null =>
  commands && {
    flushTab: async () => {},
    formatForSave: async () => false,
    closeFile: async () => {},
    saveAll: async () => {},
    hasUnfinishedEditsNow: () => false,
    inputsNow: () => new Map(),
    captureRevert: () => null,
    ...commands
  }

const newLifetime = trackLifetimes()

/** The same for tests that only have parts of the documents and of the editor. */
export function createProbedServices({
  workspace,
  editor = null,
  ...options
}: Omit<DocumentServicesOptions, 'lifetime' | 'editor'> & {
  workspace: ProjectSelection
  editor?: Partial<EditorCommands> | null
}) {
  const owner = newLifetime()
  const docs = options.documents
  if (!docs.groupStore) {
    const isIn = (ids: readonly string[]) => (tab: { id: string }) => ids.includes(tab.id)
    const unsavedIn = (ids: readonly string[]) =>
      docs
        .tabs()
        .filter(isIn(ids))
        .filter(tab => docs.getResource(tab.path)?.snapshot().dirty)
    const defaults = {
      groupStore: {
        getTab: (id: string) => docs.tabs().find(tab => tab.id === id),
        listTabs: () => docs.tabs(),
        listGroups: () => []
      },
      tabGroups: { beginClose: () => () => {} }
    }
    const unsavedWork = {
      filesNow: (scope: { tabs: readonly string[] }) =>
        unsavedIn(scope.tabs).map(tab => docs.getResource(tab.path)),
      lostPathsNow: (ids: readonly string[]) => unsavedIn(ids).map(tab => tab.path),
      saveTabs: async () => false,
      discardTabs: async () => false
    }
    Object.assign(docs, {
      ...defaults,
      ...docs,
      unsavedWork: { ...unsavedWork, ...docs.unsavedWork }
    })
  }
  if (!docs.activationRevision) Object.assign(docs, { activationRevision: () => 0 })
  if (!docs.subscribeActivation)
    Object.assign(docs, {
      subscribeActivation: (listener: () => void) =>
        workspace.subscribeProjectChange(() => listener())
    })
  const lifetime = createProjectLifetime(workspace, docs)
  return owner.run(() => createDocumentServices({ lifetime, editor: () => editor, ...options }))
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
