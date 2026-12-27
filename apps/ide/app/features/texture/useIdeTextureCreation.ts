import { captureProjectOperation, type ProjectOperation } from '~/utils/projectOperation'
import {
  applyAuthoredFeaturePlan,
  authoredPublishOptions,
  type AuthoredPlanPublisher
} from '~/utils/authoredFeaturePlan'
import {
  authoredCreateConflicts,
  createAuthoredPlanCapture,
  unsavedDocumentPaths
} from '~/utils/authoredPlanCapture'
import { isNotFound } from '~/shared/preview/layeredFiles'
import { projectFormatter } from '~/utils/projectFormatting'
import { useDialogTask } from '~/composables/useDialogTask'
import type { NotificationSink } from '~/utils/notifications'
import { parseJsonc } from '@salpland/ide-runtime/browser'
import {
  appendFlipbookFileEntry,
  normalizeTexturePath,
  parseFlipbookFileEntries,
  updateFlipbookFileEntry,
  type FlipbookEntry
} from '@salpland/editor-texture/flipbook-file'
import {
  appendAtlasTextureSource,
  createBlankTextureBytes,
  createBlankTextureSetMapBytes,
  createTextureSetSource,
  createTextureSetSourceForExistingTexture,
  flipbookTexturePath,
  normalizeTextureCreateInput,
  textureCreateTargetForPath,
  textureSetPathsForExistingTexture,
  type ExistingTextureSetMapSelection,
  type TextureCreateInput
} from '~/shared/assets/textureCreation'
import { appendFlipbookTextureSource, createFlipbookEntry } from './textureFlipbookCreation'
import { dispatchWorkspaceMutations } from '~/utils/workspaceEvents'
import type { useIdeDocuments } from '~/composables/useIdeDocuments'
import type { useProjectWorkspace } from '~/composables/useProjectWorkspace'

type Documents = ReturnType<typeof useIdeDocuments>
type Workspace = ReturnType<typeof useProjectWorkspace>

type IdeTextureCreationOptions = {
  workspace: Workspace
  documents: Documents
  /** Publishes the files a create writes, all or none, as one authored plan. */
  publisher: AuthoredPlanPublisher
  resourcePackRoot?: () => string
  openTexture: (
    path: string,
    options?: { split?: boolean; textureSetPath?: string | null }
  ) => Promise<void>
  toast: NotificationSink
}

export function useIdeTextureCreation(options: IdeTextureCreationOptions) {
  const task = useDialogTask()
  const { pending: creating, error } = task

  async function readOptionalText(operation: ProjectOperation, path: string) {
    try {
      return await operation.readText(path)
    } catch (cause) {
      operation.assertCurrent()
      if (!isNotFound(cause)) throw cause
      return null
    }
  }

  type Output = { path: string; bytes: Uint8Array; text?: string }
  const encoder = new TextEncoder()
  const textOutput = (path: string, text: string): Output => ({
    path,
    bytes: encoder.encode(text),
    text
  })

  /**
   * Write new files as one plan: none may exist on disk or in an editor, and
   * a failure part way restores every file it wrote.
   */
  async function createOutputs(
    operation: ProjectOperation,
    publish: ReturnType<typeof authoredPublishOptions>,
    outputs: () => Promise<Output[]>,
    paths: readonly string[],
    exists: (paths: string[]) => string
  ) {
    const capture = createAuthoredPlanCapture(operation, options.documents)
    const existing = await authoredCreateConflicts(capture, options.documents, paths)
    if (existing.length) throw new Error(exists(existing))
    await applyAuthoredFeaturePlan({
      operation,
      documents: options.documents,
      capture,
      writes: await outputs(),
      ...publish
    })
  }

  async function openDirtyText(operation: ProjectOperation, path: string, source: string) {
    operation.assertCurrent()
    const existing = options.documents.getByPath(path)
    if (existing) {
      await operation.run(() => options.documents.getResource(path)?.commit(source))
      options.documents.pin(existing.id)
    }
    options.documents.open({ path, content: source, dirty: true, preview: false })
  }

  async function createTexture(
    input: TextureCreateInput,
    projectNamespace: string | null | undefined,
    projectName: string | undefined
  ): Promise<boolean> {
    if (task.snapshot().pending) return false
    const operation = captureProjectOperation(options.workspace.currentProject, options.documents)
    if (!operation) return false
    const opened = operation.project
    const { isCurrent } = operation
    const publish = authoredPublishOptions(options.publisher)
    return task.run(
      async () => {
        const normalized = normalizeTextureCreateInput(
          input,
          projectNamespace?.trim() || projectName?.trim() || null
        )
        const resourcePackName = projectNamespace?.trim() || projectName?.trim() || 'resource_pack'
        const format = projectFormatter(operation.fs)
        // The atlas and flipbook gain an entry as unsaved edits for review;
        // the new texture files are written together, or not at all.
        const overlays: Array<{ path: string; source: string }> = []
        if (normalized.atlasPath && normalized.atlasKey) {
          const source = await readOptionalText(operation, normalized.atlasPath)
          const atlas = await appendAtlasTextureSource(
            source,
            normalized.target.mode === 'item' ? 'item' : 'block',
            normalized.atlasKey,
            normalized.textureReference,
            resourcePackName,
            parseJsonc
          )
          overlays.push({
            path: normalized.atlasPath,
            source: source === null ? await format(normalized.atlasPath, atlas) : atlas
          })
        }
        if (normalized.flipbookPath) {
          const source = await readOptionalText(operation, normalized.flipbookPath)
          const flipbook = await appendFlipbookTextureSource(
            source,
            createFlipbookEntry(normalized),
            parseJsonc
          )
          overlays.push({
            path: normalized.flipbookPath,
            source: source === null ? await format(normalized.flipbookPath, flipbook) : flipbook
          })
        }

        await createOutputs(
          operation,
          publish,
          async () => [
            {
              path: normalized.texturePath,
              bytes: await createBlankTextureBytes(
                normalized.texturePath,
                normalized.outputWidth,
                normalized.outputHeight
              )
            },
            ...(await Promise.all(
              Object.entries(normalized.textureSetMapPaths).map(async ([mapName, mapPath]) => ({
                path: mapPath,
                bytes: await createBlankTextureSetMapBytes(
                  mapName,
                  mapPath,
                  normalized.outputWidth,
                  normalized.outputHeight
                )
              }))
            )),
            ...(normalized.textureSetPath
              ? [
                  textOutput(
                    normalized.textureSetPath,
                    await format(normalized.textureSetPath, createTextureSetSource(normalized))
                  )
                ]
              : [])
          ],
          [
            normalized.texturePath,
            ...Object.values(normalized.textureSetMapPaths),
            ...(normalized.textureSetPath ? [normalized.textureSetPath] : [])
          ],
          existing =>
            existing[0] === normalized.texturePath
              ? `Texture already exists: ${normalized.texturePath}`
              : `Texture output already exists: ${existing.join(', ')}`
        )

        for (const overlay of overlays) {
          if (!isCurrent()) return
          await dispatchWorkspaceMutations(
            {
              session: opened.session,
              fs: opened.fs,
              isCurrent,
              notifyLsp: (path, source, revision) => publish.notify(path, source, { revision }),
              scheduleWatch: publish.scheduleWatchBuild
            },
            [{ kind: 'change', path: overlay.path, content: overlay.source }]
          )
          if (!isCurrent()) return
          await openDirtyText(operation, overlay.path, overlay.source)
        }

        if (!isCurrent()) return
        await options.openTexture(normalized.texturePath, {
          split: false,
          textureSetPath: normalized.textureSetPath ?? undefined
        })
      },
      message => {
        options.toast.add({
          title: 'Texture creation failed',
          description: message,
          color: 'error',
          icon: 'i-lucide-image-off'
        })
      },
      isCurrent
    )
  }

  async function createTextureSetForExistingTexture(input: {
    texturePath: string
    width: number
    height: number
    maps: ExistingTextureSetMapSelection
  }): Promise<boolean> {
    if (task.snapshot().pending) return false
    const operation = captureProjectOperation(options.workspace.currentProject, options.documents)
    if (!operation) return false
    const { isCurrent } = operation
    const publish = authoredPublishOptions(options.publisher)
    return task.run(
      async () => {
        if (input.maps.normal && input.maps.heightmap)
          throw new Error('Choose either a normal map or a heightmap.')
        if (input.maps.mer && input.maps.mers) throw new Error('Choose either MER or MERS.')
        if (!input.maps.normal && !input.maps.heightmap && !input.maps.mer && !input.maps.mers) {
          throw new Error('Select at least one linked texture-set map.')
        }
        const dimensions = {
          width: Math.max(1, Math.floor(input.width)),
          height: Math.max(1, Math.floor(input.height))
        }
        const paths = textureSetPathsForExistingTexture(input.texturePath, input.maps)
        await createOutputs(
          operation,
          publish,
          async () => [
            ...(await Promise.all(
              Object.entries(paths.mapPaths).map(async ([mapName, mapPath]) => ({
                path: mapPath,
                bytes: await createBlankTextureSetMapBytes(
                  mapName,
                  mapPath,
                  dimensions.width,
                  dimensions.height
                )
              }))
            )),
            textOutput(
              paths.textureSetPath,
              await projectFormatter(operation.fs)(
                paths.textureSetPath,
                createTextureSetSourceForExistingTexture(input.texturePath, paths.mapPaths)
              )
            )
          ],
          [paths.textureSetPath, ...Object.values(paths.mapPaths)],
          existing => `Texture output already exists: ${existing.join(', ')}`
        )
        if (!isCurrent()) return
        await options.openTexture(input.texturePath, {
          split: false,
          textureSetPath: paths.textureSetPath
        })
      },
      message => {
        options.toast.add({
          title: 'Texture-set setup failed',
          description: message,
          color: 'error',
          icon: 'i-lucide-boxes'
        })
      },
      isCurrent
    )
  }

  async function createAnimationForExistingTexture(input: {
    texturePath: string
    width: number
    height: number
    frameCount: number
    ticksPerFrame: number
  }): Promise<boolean> {
    if (task.snapshot().pending) return false
    const operation = captureProjectOperation(options.workspace.currentProject, options.documents)
    if (!operation) return false
    const { isCurrent } = operation
    const publish = authoredPublishOptions(options.publisher)
    return task.run(
      async () => {
        const frameCount = Math.floor(Number(input.frameCount))
        const ticksPerFrame = Math.floor(Number(input.ticksPerFrame))
        if (!Number.isFinite(frameCount) || frameCount < 1)
          throw new Error('Animation needs at least one frame.')
        if (!Number.isFinite(ticksPerFrame) || ticksPerFrame < 1)
          throw new Error('Ticks per frame must be positive.')
        if (
          input.width < 1 ||
          input.height < 1 ||
          input.height % frameCount !== 0 ||
          input.height / frameCount !== input.width
        ) {
          throw new Error(
            'The selected frame count must divide the texture into square vertical frames.'
          )
        }
        const target = textureCreateTargetForPath(input.texturePath, 'file', {
          resourcePack: options.resourcePackRoot?.() ?? 'RP'
        })
        const flipbookPath = flipbookTexturePath(target)
        const atlasTile = normalizeTexturePath(input.texturePath).split('/').pop() ?? 'texture'
        const entry: FlipbookEntry = {
          flipbook_texture: normalizeTexturePath(input.texturePath),
          atlas_tile: atlasTile,
          frames: Array.from({ length: frameCount }, (_, index) => index),
          ticks_per_frame: ticksPerFrame
        }
        if (unsavedDocumentPaths(options.documents, [flipbookPath]).length)
          throw new Error(`Save or revert ${flipbookPath} before adding an animation.`)
        // The plan writes over exactly the flipbook read here, or reports a conflict.
        const capture = createAuthoredPlanCapture(operation, options.documents)
        const existing = await capture.readText(flipbookPath)
        let source: string
        if (!existing) {
          source = await projectFormatter(operation.fs)(
            flipbookPath,
            await appendFlipbookFileEntry(null, entry, parseJsonc)
          )
        } else {
          const entries = await parseFlipbookFileEntries(existing, parseJsonc)
          const entryIndex = entries.findIndex(
            candidate =>
              normalizeTexturePath(String(candidate.flipbook_texture ?? '')) ===
              entry.flipbook_texture
          )
          source =
            entryIndex >= 0
              ? await updateFlipbookFileEntry(existing, entryIndex, entry, parseJsonc)
              : await appendFlipbookFileEntry(existing, entry, parseJsonc)
        }
        await applyAuthoredFeaturePlan({
          operation,
          documents: options.documents,
          capture,
          writes: [textOutput(flipbookPath, source)],
          ...publish
        })
        if (!isCurrent()) return
        options.documents.open({
          path: flipbookPath,
          content: source,
          dirty: false,
          preview: false
        })
      },
      message => {
        options.toast.add({
          title: 'Animation setup failed',
          description: message,
          color: 'error',
          icon: 'i-lucide-film'
        })
      },
      isCurrent
    )
  }

  return {
    creating,
    error,
    clearError: task.clearError,
    createTexture,
    createTextureSetForExistingTexture,
    createAnimationForExistingTexture
  }
}
