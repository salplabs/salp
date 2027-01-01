import { createEffect, createSignal, untrack } from '@solidjs/signals'
import { editJsonc, type Jsonc } from '@salplabs/json-source'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import { modelPreviewSeedKindForPath } from '../../modelKinds'
import { createStudioFileHistory } from '../../studioFileHistory'
import type { PreviewBlock } from './block'
import type { PreviewOwner } from './owner'
import type { PreviewPlayback } from './playback'
import { ownFileExists, readOwnText } from './projectFiles'
import type { PreviewScene } from './scene'
import type { PreviewSubject } from './subject'
import type { PreviewHost } from './types'

/** The brush saves PNG bytes, so it paints PNG textures only (not TGA or JPEG). */
export const paintablePath = (path: string) => /\.png$/i.test(path) && !isReadonlyResourcePath(path)

/** Edits of the project files beside the open one: each is one undo step, and what it changed is drawn again. */
export function createFileEdits(
  { props, viewerSession }: PreviewHost,
  {
    subject: { geometry },
    owner,
    scene: { liveTexture },
    playback,
    block
  }: {
    subject: PreviewSubject
    owner: PreviewOwner
    scene: PreviewScene
    playback: PreviewPlayback
    block: PreviewBlock
  }
) {
  const [fileEditNotice, setFileEditNotice] = createSignal<string | null>(null)
  async function stepFiles(back: boolean) {
    try {
      const result = back ? await fileHistory.undo() : await fileHistory.redo()
      setFileEditNotice(
        typeof result === 'object'
          ? `${result.changed} changed since; ${back ? 'undo' : 'redo'} would overwrite it.`
          : null
      )
      if (result === 'done') await reloadEntity()
    } catch (cause) {
      setFileEditNotice(cause instanceof Error ? cause.message : String(cause))
    }
  }
  const fileHistory = createStudioFileHistory(() => {
    const { context, files } = props
    return files && context?.writeText
      ? {
          files,
          exists: path => ownFileExists(context, path),
          // Undo compares against the project's file: vanilla's at the same path is not one.
          readText: path => readOwnText(context, path),
          readBytes: path => (context.readProjectBytes ?? context.readBytes)(path),
          createText: context.writeText,
          ...(context.writeBytes ? { createBytes: context.writeBytes } : {}),
          ...(context.removeFile ? { remove: context.removeFile } : {}),
          // The edit is made either way; a stale index only delays what it draws.
          settle: async () => context.settleEdits?.().catch(() => undefined)
        }
      : null
  })
  /** Changes with the entity's edited files; what the studio keeps beside the project is not one. */
  const entityFilesRevision = () =>
    (props.files?.opened() ?? [])
      .filter(document => !document.sourcePaths?.[0]?.startsWith('salp/'))
      .reduce((total, document) => total + document.revision.value, 0)
  let loadedFilesRevision = 0
  // A revert, or another editor's edit of the same file: draw what it holds now.
  createEffect(
    entityFilesRevision,
    revision => {
      if (untrack(() => revision === loadedFilesRevision)) return
      const timer = setTimeout(() => {
        if (untrack(entityFilesRevision) === loadedFilesRevision) return
        void untrack(async () => {
          await props.context?.settleEdits?.().catch(() => undefined)
          await reloadOwner()
        }).catch(() => undefined)
      }, 200)
      return () => clearTimeout(timer)
    },
    { defer: true }
  )

  /** Load the entity again after its files changed, keeping the scenario and game view. */
  async function reloadEntity() {
    const context = props.context
    if (!context) return
    loadedFilesRevision = untrack(entityFilesRevision)
    const generation = viewerSession.generation()
    const state = await owner.rereadState(context)
    if (!viewerSession.isCurrent(generation)) return
    owner.writeEntityState(state)
    playback.applyEntity(state)
  }

  /** Read the block file again and redraw it, keeping the chosen states and look. */
  async function reloadBlock() {
    loadedFilesRevision = untrack(entityFilesRevision)
    await block.reloadBlock()
  }

  /** Load what owns the model again after its file changed: the block, or the entity. */
  async function reloadOwner() {
    if (modelPreviewSeedKindForPath(props.path) === 'block') await reloadBlock()
    else await reloadEntity()
  }

  /**
   * Change a project file the studio edits: `change` gets its text as it is
   * now and returns the new text, or null when the change does not fit
   * (`what` names the file in that message). One undo step, then `reload`.
   * Returns why it could not, or null.
   */
  async function editProjectFile(
    path: string,
    change: (file: Jsonc) => Jsonc | null,
    what: string,
    reload: () => Promise<void>
  ): Promise<string | null> {
    const context = props.context
    if (!context?.writeText) return 'This preview cannot change files.'
    try {
      const text = await context.readText(path)
      const next = editJsonc(text, change)
      if (next === null) return `That change does not fit ${what} as it is now.`
      if (next === text) return null
      await fileHistory.write(path, next)
      await reload()
      return null
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause)
    }
  }

  return {
    fileHistory,
    setFileEditNotice,
    reloadEntity,
    reloadBlock,
    reloadOwner,
    editProjectFile,
    exposed: {
      reloadEntity,
      /**
       * Change a PNG texture's pixels (moving paint with UVs, a UV template):
       * `change` gets its pixels and pixels per geometry texel and returns the
       * new pixels, or null to leave it. `texelWidth` is the texture width the
       * change's texels are measured in (the geometry's, unless an edit just
       * changed it). One undo step; an error message, or null.
       */
      editTexture: async (
        path: string,
        change: (image: ImageData, scale: number) => ImageData | null,
        texelWidth?: number
      ): Promise<string | null> => {
        if (!props.files || !paintablePath(path))
          return 'Only PNG textures in the project can change here.'
        let next: ImageData | null = null
        try {
          await fileHistory.editTexture(path, image => {
            const width =
              texelWidth || Number(geometry()?.description?.texture_width) || image.width
            return (next = change(image, image.width / width))
          })
        } catch (cause) {
          return cause instanceof Error ? cause.message : String(cause)
        }
        if (!next) return null
        if (liveTexture()?.path === path)
          viewerSession.snapshot()?.getModel?.()?.setTextureImage?.(next)
        return null
      },
      /**
       * Change the block's file: one undo step; the block is read and drawn
       * again. Returns why it could not, or null.
       */
      editBlock: async (change: (file: Jsonc) => Jsonc | null): Promise<string | null> => {
        const file = block.exposed.blockFile()
        if (!file) return 'This block cannot change here.'
        return editProjectFile(file, change, 'the block file', reloadBlock)
      },
      /**
       * Change the entity's file: `change` gets its text as it is now and
       * returns the new text, or null when the change does not fit. One undo
       * step; the entity reloads. Returns why it could not, or null.
       */
      editEntity: async (change: (file: Jsonc) => Jsonc | null): Promise<string | null> => {
        const path = owner.entityOwnerPath()
        if (!path) return 'No entity file to change.'
        return editProjectFile(path, change, 'the entity file', reloadEntity)
      },
      readProjectText: (path: string): Promise<string> =>
        props.context ? props.context.readText(path) : Promise.reject(new Error('No project')),
      /** Whether project files can be written from the studio. */
      canWriteProject: () => !!props.files && !!props.context?.writeText,
      /** Change a project file the studio edits: one undo step, saved with the tab. */
      writeProjectText: fileHistory.write,
      /**
       * Rewrite a file the studio keeps beside the project, such as graph
       * layouts; it may not exist yet. Saved with the tab, but not undone.
       */
      updateProjectSidecar: async (path: string, update: (text: string) => string) => {
        const document = props.files?.open(path)
        if (!document) throw new Error('This preview cannot change project files.')
        await document.flush?.()
        const transaction = document.createTransaction()
        transaction.rewrites.add(document)
        if (!(await document.edit(() => update(document.snapshot().source), { transaction })))
          throw new Error(`${path} could not be changed.`)
      },
      /** Changes with every edit, save and revert of the files this tab edits. */
      filesRevision: () => props.files?.linkedRevision() ?? 0,
      canUndoFileEdit: fileHistory.canUndo,
      canRedoFileEdit: fileHistory.canRedo,
      /** Undo the last studio file edit, unless the file changed since (then say so). */
      undoFileEdit: () => stepFiles(true),
      redoFileEdit: () => stepFiles(false),
      /** Why the last file edit, undo or redo did not run, until the next one. */
      fileEditNotice: () => fileEditNotice()
    }
  }
}
export type FileEdits = ReturnType<typeof createFileEdits>
