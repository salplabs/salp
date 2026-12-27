import type { FileOpenerDefinition, FileOpenerHost, FileOpenRequest } from '~/shared/fileOpeners'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { resolveBedrockFileType } from '~/utils/bedrockFileTypes'
import { supportsAnimationEditType, supportsModelEditSeedType } from './modelKinds'
import { createModelEditTab, reuseModelEditTab } from './modelContracts'

type ModelEditRequest = Pick<
  FileOpenRequest,
  'path' | 'intent' | 'preview' | 'beside' | 'split' | 'isCurrent'
> & {
  animationPath?: string | null
  initialTool?: 'animate' | null
  focusPart?: FileOpenRequest['focusPart']
}

function captureOpening(host: FileOpenerHost, request: ModelEditRequest) {
  const opened = host.project(request.path)
  if (!opened) return null
  const documents = host.documents
  const controller = documents.controller
  const sources = controller.sources
  const isCurrent = () =>
    host.project(request.path) === opened &&
    host.documents === documents &&
    documents.controller === controller &&
    controller.sources === sources &&
    sources.active &&
    (request.isCurrent?.() ?? true)
  return { opened, documents, isCurrent }
}

type ModelOpening = NonNullable<ReturnType<typeof captureOpening>>

/** All IO finishes before placement or source ownership changes. */
function publishModelEdit(
  host: FileOpenerHost,
  request: ModelEditRequest,
  opening: ModelOpening,
  handoff?: () => void
) {
  if (!opening.isCurrent()) return
  host.showEditor()
  if (!opening.isCurrent()) return
  host.placeEditor({
    beside: request.beside,
    split: request.split ?? request.intent === 'explicit'
  })
  if (!opening.isCurrent()) return
  handoff?.()
  if (!opening.isCurrent()) return
  const input = {
    path: request.path,
    seedIdentifier: null,
    animationPath: request.animationPath,
    initialTool: request.initialTool,
    focusPart: request.focusPart,
    preview: request.preview ?? false
  }
  // The pane owns source loading and linked asset discovery. Publishing now
  // lets its code and local geometry load while project indexing continues.
  opening.documents.openEditorTab(createModelEditTab(input), tab => {
    const reassociating =
      input.animationPath !== undefined && (tab.animationPath ?? null) !== input.animationPath
    // A different animation needs another view while this composite owns edits;
    // its history and sidecar state must keep a real owner until saved or closed.
    if (reassociating && opening.documents.tabHost.isDirty(tab.id)) return false
    reuseModelEditTab(tab, input)
  })
}

async function openModelEdit(host: FileOpenerHost, request: ModelEditRequest): Promise<void> {
  const opening = captureOpening(host, request)
  if (!opening?.isCurrent()) return
  try {
    const type = await resolveBedrockFileType(request.path)
    if (!opening.isCurrent()) return
    if (!supportsModelEditSeedType(type))
      throw new Error('This file cannot be opened in Model Studio.')
    publishModelEdit(host, request, opening)
  } catch (error) {
    if (opening.isCurrent()) host.fail('Could not open Model Studio', error)
  }
}

async function openAnimationEdit(host: FileOpenerHost, request: FileOpenRequest): Promise<void> {
  const opening = captureOpening(host, request)
  if (!opening?.isCurrent()) return
  const context = host.modelPreviewContext()
  if (!context) {
    if (opening.isCurrent()) host.warn('Animation editor unavailable', 'No project is open.')
    return
  }
  const { path } = request
  const { documents } = opening
  try {
    // Animation navigation needs a model owner from the completed index.
    await host.waitForLanguageIndex()
    if (!opening.isCurrent()) return
    // Keep geometry parsing out of the cold opener graph.
    const { resolveAnimationAssets } = await import('./previewAssets')
    if (!opening.isCurrent()) return
    const assets = await resolveAnimationAssets(context, path)
    if (!opening.isCurrent()) return
    const related = request.relatedPaths
    const inContext = (candidate: string) =>
      related?.some(path => sameDocumentPath(path, candidate))
    const owner = related
      ? assets?.owners.find(entry => inContext(entry.clientEntityPath))
      : assets?.owners[0]
    const geometry = related
      ? assets?.geometries.find(entry => inContext(entry.geometryPath))
      : assets?.geometries[0]
    const seedPath = owner?.clientEntityPath ?? geometry?.geometryPath
    if (!seedPath || !assets?.geometries.length) {
      if (request.intent === 'default' && !related) {
        await host.openText(path, { preview: request.preview, beside: request.beside })
        return
      }
      throw new Error(
        related
          ? 'No linked model geometry was found for this animation in the selected feature.'
          : 'No linked model geometry was found for this animation.'
      )
    }
    const type = await resolveBedrockFileType(seedPath)
    if (!opening.isCurrent()) return
    if (!supportsModelEditSeedType(type))
      throw new Error('This file cannot be opened in Model Studio.')

    let animationText = await documents.readResourceSource(path)
    if (!opening.isCurrent()) return
    if (animationText === undefined) {
      try {
        animationText = await opening.opened.fs.readText(path)
      } catch {
        // The pane reports an unavailable optional animation source.
      }
      if (!opening.isCurrent()) return
      // A text edit may have arrived while storage was being read.
      animationText = (await documents.readResourceSource(path)) ?? animationText
      if (!opening.isCurrent()) return
    }
    const animationSource = documents.getResource(path)
    const animationDirty = animationSource?.dirty.value ?? false
    // Closing a text tab releases its document owner synchronously. Keep the
    // canonical source and history alive until the background owner acquires it.
    const retained = animationSource
      ? documents.resources.acquire(animationSource.identity, () => animationSource)
      : undefined
    try {
      publishModelEdit(
        host,
        {
          ...request,
          path: seedPath,
          animationPath: path,
          initialTool: 'animate'
        },
        opening,
        () => {
          const focusedGroup = documents.groupStore.getGroup(
            documents.groupStore.getFocusedGroupId()
          )
          for (const tabId of [...(focusedGroup?.tabIds ?? [])]) {
            const tab = documents.groupStore.getTab(tabId)
            // A retained feature member must keep its own source view and editor state.
            if (
              request.reuseAcrossGroups !== false &&
              tab?.kind === 'file' &&
              !tab.featureSlot &&
              sameDocumentPath(tab.path, path)
            )
              documents.closeTab(tabId)
          }
          if (animationText !== undefined) {
            documents.openInBackground({ path, content: animationText, dirty: animationDirty })
          }
        }
      )
    } finally {
      retained?.release()
    }
  } catch (error) {
    if (opening.isCurrent()) host.fail('Could not open animation editor', error)
  }
}

const modelEditOpener: FileOpenerDefinition = {
  id: 'model-edit',
  editorKinds: ['model-edit'],
  matchesView: (tab, target) =>
    tab.kind === 'model-edit' &&
    sameDocumentPath(tab.path, target.path) &&
    !tab.seedIdentifier &&
    !tab.animationPath,
  actionId: 'explorer.modelEditor',
  label: 'Model Studio',
  icon: 'i-lucide-hammer',
  sourceAction: {
    id: 'edit.model',
    title: 'Edit Model',
    category: 'Model Studio',
    keywords: ['geometry', 'model', 'edit', 'rig']
  },
  supports: ({ fileType }) => supportsModelEditSeedType(fileType),
  opensByDefault: ({ fileType }) => fileType === 'geometry',
  open: (request, host) => openModelEdit(host, request)
}

export const modelFileOpeners: readonly FileOpenerDefinition[] = [
  modelEditOpener,
  {
    id: 'animation',
    editorKinds: ['model-edit'],
    matchesView: (tab, target) =>
      tab.kind === 'model-edit' &&
      !!tab.animationPath &&
      sameDocumentPath(tab.animationPath, target.path),
    actionId: 'explorer.animationEditor',
    label: 'Animation Editor',
    icon: 'i-lucide-film',
    sourceAction: {
      id: 'edit.animation',
      title: 'Edit Animation',
      category: 'Model Studio',
      keywords: ['animation', 'edit', 'keyframe']
    },
    supports: ({ fileType }) => supportsAnimationEditType(fileType),
    opensByDefault: ({ fileType }) => supportsAnimationEditType(fileType),
    open: (request, host) => openAnimationEdit(host, request)
  }
]
