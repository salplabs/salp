import { createSignal } from '@solidjs/signals'
import type { EntityState } from '@salplabs/model-viewer/core'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import { blockStates } from '../../blockPreview'
import { loadEntityState } from '../../entityStateSources'
import { modelPreviewSeedKindForPath } from '../../modelKinds'
import { ownFileExists, readJson } from './projectFiles'
import type { PreviewSubject } from './subject'
import type { ModelPreviewPanelProps } from './types'

/** The entity, attachable or block that shows the open model, and how it looks at rest. */
export function createPreviewOwner(props: ModelPreviewPanelProps, subject: PreviewSubject) {
  const [entityState, writeEntityState] = createSignal<EntityState | null>(null)
  /** Whether the lookup for the entity that shows this model has answered. */
  const [entityResolved, setEntityResolved] = createSignal(false)
  const [entityOwnerPath, setEntityOwnerPath] = createSignal<string | null>(null)
  /** The block that shows the open geometry file, when no entity or attachable does. */
  const [geometryBlock, setGeometryBlock] = createSignal<{
    path: string
    identifier: string | null
  } | null>(null)
  /** The texture files the model's owner names, beside those connected to the geometry. */
  const [ownerTextureFiles, setOwnerTextureFiles] = createSignal<string[]>([])
  const textureFiles = () => [...new Set([...subject.connectedTextures(), ...ownerTextureFiles()])]

  /**
   * A client entity or attachable rests as in the game, like its thumbnail:
   * the clips its controllers start, the parts and texture its render
   * controllers pick. Geometry edits load it too, for the Play dock, but
   * show the bind pose until the dock runs the entity. An answer that is no
   * longer `wanted` is dropped before it replaces a known owner.
   */
  async function restingState(
    context: ModelPreviewContext,
    wanted: () => boolean = () => true
  ): Promise<EntityState | null> {
    const kind = modelPreviewSeedKindForPath(props.path)
    // A behavior entity or a geometry rests as the client entity that shows it.
    const visual =
      kind === 'entity' || kind === 'geometry'
        ? await Promise.resolve(context.requestFeatureVisual?.(props.path)).catch(() => null)
        : null
    if (!wanted()) return null
    const owner =
      kind === 'clientEntity' || kind === 'attachable'
        ? props.path
        : visual?.type === 'model'
          ? visual.owner.path
          : null
    setEntityOwnerPath(owner)
    // The owner's textures, so render controller references resolve while editing too.
    const ownerTextures =
      visual?.type === 'model'
        ? visual.owner.texturePaths
        : owner
          ? ((await Promise.resolve(context.requestModelAssets(owner)).catch(() => null))?.owners[0]
              ?.texturePaths ?? [])
          : []
    setOwnerTextureFiles([...ownerTextures])
    const block = kind === 'geometry' && !owner ? await blockShowing(context, props.path) : null
    if (!wanted()) return null
    setGeometryBlock(block)
    const state = owner ? await loadEntityState(context, owner).catch(() => null) : null
    // A load that was replaced knows nothing of the one that runs now.
    if (wanted()) setEntityResolved(true)
    return state
  }

  /** The first block that draws a geometry of the file at `path`, in any permutation. */
  async function blockShowing(context: ModelPreviewContext, path: string) {
    try {
      const { owners } = await context.requestModelAssets(path)
      const block = owners.find(owner => owner.kind === 'block')
      if (!block) return null
      const document = await readJson(context, block.path)
      return { path: block.path, identifier: blockStates(document).identifier }
    } catch {
      return null
    }
  }

  /** Look the owner up again after its files changed. */
  async function rereadState(context: ModelPreviewContext) {
    const known = entityOwnerPath()
    const knownTextures = ownerTextureFiles()
    let state = await restingState(context)
    // Just after the studio writes the entity, the index may not know it yet: keep its owner,
    // while its file is still there (undoing the setup removes it).
    if (!state && known) {
      const exists = await ownFileExists(context, known)
      if (exists) {
        setEntityOwnerPath(known)
        setOwnerTextureFiles(knownTextures)
        state = await loadEntityState(context, known).catch(() => null)
      }
    }
    return state
  }
  return {
    entityState,
    writeEntityState,
    entityResolved,
    setEntityResolved,
    entityOwnerPath,
    setEntityOwnerPath,
    geometryBlock,
    setGeometryBlock,
    ownerTextureFiles,
    setOwnerTextureFiles,
    textureFiles,
    restingState,
    rereadState
  }
}
export type PreviewOwner = ReturnType<typeof createPreviewOwner>
