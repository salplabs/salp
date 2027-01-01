import { createSignal } from '@solidjs/signals'
import { geometryEntryFromValue, type GeometryEntry } from '@salplabs/editor-model'
import type { EntityPassRequest } from '@salplabs/model-viewer'
import type { PreviewTextureAsset } from '~/shared/preview/assetStore'
import type { MissingAsset } from '~/shared/preview/missingAssets'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import { restingTexturePath } from '../../entityStateSources'
import { loadGeometryParents } from '../../geometryParents'
import { modelPreviewSeedKindForPath } from '../../modelKinds'
import type { PreviewLookups } from './lookups'
import type { PreviewOwner } from './owner'
import { readJson } from './projectFiles'
import type { PreviewSubject } from './subject'
import type { PreviewTextures } from './textures'
import type { PreviewHost } from './types'

/** The player an attachable is shown on: vanilla's humanoid in Steve's skin. */
const WEARER_GEOMETRY = 'geometry.humanoid.custom'
const WEARER_SKIN = 'textures/entity/steve'
const WEARER_PASS = '#wearer'

export type GeometryPass = {
  controller: string
  geometry: GeometryEntry
  textureUrls: string[]
  material: string | null
  offset?: readonly [number, number, number]
}
/** Passes with the textures they hold. */
type Passes = { passes: GeometryPass[]; assets: PreviewTextureAsset[] }
const NONE: Passes = { passes: [], assets: [] }

/**
 * Geometry drawn beside the model: what an entity's render controllers add, the player who wears
 * an attachable, and the blocks around a block.
 */
export function createPreviewPasses(
  { props, viewerSession }: PreviewHost,
  {
    subject,
    owner,
    textures: { resolveTextureUrl },
    lookups: { reportMissing }
  }: {
    subject: PreviewSubject
    owner: PreviewOwner
    textures: PreviewTextures
    lookups: PreviewLookups
  }
) {
  let entity = NONE
  let neighbours = NONE
  let wearer = NONE
  const [wearerShown, markWearerShown] = createSignal(false)
  let passRequest = 0
  let wearerRequest = 0
  const release = ({ assets }: Passes) => assets.forEach(asset => asset.release())

  /** Draw the passes again, such as after the model was built again without them. */
  function drawPasses() {
    viewerSession
      .snapshot()
      ?.setGeometryPasses?.([...entity.passes, ...wearer.passes, ...neighbours.passes])
  }
  function releaseEntityPasses() {
    // Those that still load are no longer wanted.
    passRequest++
    release(entity)
    entity = NONE
    reportMissing('passes', [])
  }
  function releaseWearer() {
    wearerRequest++
    release(wearer)
    wearer = NONE
    markWearerShown(false)
  }
  function setNeighbours(next: Passes | null) {
    release(neighbours)
    neighbours = next ?? NONE
  }

  /** A pass's geometry (by identifier, project over vanilla) and its texture files, loaded. */
  async function loadPass(
    context: ModelPreviewContext,
    controller: string,
    geometryId: string,
    texturePaths: readonly (string | null | undefined)[],
    material: string | null,
    absent: MissingAsset[]
  ): Promise<Passes | null> {
    const known = subject.groupedGeometries().find(entry => entry.geometryId === geometryId)
    const path =
      known?.geometryPath ??
      (
        await context
          .requestLightningFind({
            fileType: 'geometry',
            cacheKey: 'identifier',
            matches: [geometryId]
          })
          .catch(() => [] as string[])
      )[0]
    const document = path ? await readJson(context, path) : null
    if (!document) {
      absent.push({ kind: 'geometry', name: geometryId, ...(path ? { unreadable: true } : {}) })
      return null
    }
    const parent = await loadGeometryParents(context, document).catch(() => undefined)
    const geometry = geometryEntryFromValue(document, geometryId, { parent })
    const textures = (
      await Promise.all(
        texturePaths.map(texturePath =>
          texturePath ? resolveTextureUrl(texturePath, absent) : null
        )
      )
    ).filter(texture => !!texture)
    const assets = textures.flatMap(texture => (texture.asset ? [texture.asset] : []))
    const drawn = textures.filter(texture => texture.loadedPath)
    if (!geometry || !drawn.length) {
      for (const asset of assets) asset.release()
      return null
    }
    return {
      passes: [{ controller, geometry, textureUrls: drawn.map(texture => texture.url), material }],
      assets
    }
  }

  /** Load the geometry and texture layers of each render controller pass, then draw them. */
  async function applyEntityPasses(passes: readonly EntityPassRequest[]) {
    const request = ++passRequest
    const context = props.context
    if (!context) return
    const absent: MissingAsset[] = []
    const loaded = await Promise.all(
      passes.map(pass =>
        loadPass(
          context,
          pass.controller,
          pass.geometry,
          pass.textures.map(reference => restingTexturePath(owner.textureFiles(), reference)),
          pass.material,
          absent
        )
      )
    )
    const held = loaded.flatMap(entry => entry?.assets ?? [])
    if (request !== passRequest || !viewerSession.snapshot()) {
      for (const asset of held) asset.release()
      return
    }
    releaseEntityPasses()
    reportMissing('passes', absent)
    entity = { passes: loaded.flatMap(entry => entry?.passes ?? []), assets: held }
    drawPasses()
  }

  /**
   * Show an attachable on a player (vanilla `geometry.humanoid.custom` in
   * Steve's skin), posed by the attachable's bones of the same names, as
   * the game mounts it.
   */
  async function setWearerShown(shown: boolean) {
    const context = props.context
    releaseWearer()
    reportMissing('wearer', [])
    const request = wearerRequest
    if (shown && context) {
      const absent: MissingAsset[] = []
      const [skin] = await Promise.resolve(
        context.requestTextureFiles?.([WEARER_SKIN]) ?? [null]
      ).catch(() => [null])
      const loaded = await loadPass(
        context,
        WEARER_PASS,
        WEARER_GEOMETRY,
        [skin ?? WEARER_SKIN],
        'entity_alphatest',
        absent
      )
      if (request !== wearerRequest) {
        if (loaded) release(loaded)
        return
      }
      wearer = loaded ?? NONE
      markWearerShown(!!loaded)
      reportMissing('wearer', absent)
    }
    drawPasses()
  }

  return {
    drawPasses,
    applyEntityPasses,
    releaseEntityPasses,
    setNeighbours,
    release() {
      releaseEntityPasses()
      releaseWearer()
      setNeighbours(null)
    },
    exposed: {
      /** Whether the studio shows an attachable, which a wearer can carry. */
      isAttachable: () => {
        const path = owner.entityOwnerPath()
        return !!path && modelPreviewSeedKindForPath(path) === 'attachable'
      },
      wearerShown,
      setWearerShown
    }
  }
}
export type PreviewPasses = ReturnType<typeof createPreviewPasses>
