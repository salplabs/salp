import { createSignal, untrack } from '@solidjs/signals'
import type { GeometryEntry } from '@salplabs/editor-model'
import type { WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import { loadWorldBlockLibrary } from '~/features/shared/worldBlocks'
import {
  blockConditionHolds,
  blockPermutations as matchBlockPermutations,
  resolveCustomBlockModel,
  resolvedBlockComponents,
  terrainReference,
  type BlockPermutationMatch,
  type BlockVisualKind
} from '~/features/voxel-studio/engine/blockModels'
import { missingTexture } from '~/workbench/preview/missingAssets'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import {
  cullBlockGeometry,
  cullingRules,
  fullBlockGeometry,
  VANILLA_NEIGHBOURS,
  type CullingRule,
  type NeighbourKind
} from '../../blockNeighbourhood'
import {
  blockPreviewContext,
  blockStates,
  defaultBlockStateValues,
  type BlockStateDefinition,
  type BlockStateValue
} from '../../blockPreview'
import { modelPreviewSeedKindForPath } from '../../modelKinds'
import type { PreviewLookups } from './lookups'
import type { PreviewPasses } from './passes'
import { readJson } from './projectFiles'
import type { PreviewScene } from './scene'
import type { PreviewSubject } from './subject'
import type { PreviewTextures } from './textures'
import type { PreviewHost } from './types'

/** The open block: its states, the look they pick, and the blocks around it. */
export function createPreviewBlock(
  { props, viewerSession }: PreviewHost,
  {
    subject,
    lookups: { reportMissing },
    textures: { resolveTextureUrl },
    passes,
    scene
  }: {
    subject: PreviewSubject
    lookups: PreviewLookups
    textures: PreviewTextures
    passes: PreviewPasses
    scene: PreviewScene
  }
) {
  const {
    drawnGeometryNow,
    selectedTexture,
    setLoadedFormat,
    setBlockDrawsOther,
    blockDefinition,
    setBlockDefinition,
    setBlockContext
  } = subject
  const [blockStateValues, writeBlockStateValues] = createSignal<Record<string, BlockStateValue>>(
    {}
  )
  const [blockPermutations, setBlockPermutations] = createSignal<BlockPermutationMatch[]>([])
  /** The block file as parsed, read again after the studio writes it. */
  const [blockDocument, setBlockDocument] = createSignal<unknown>(null)
  /** Which look of the block the stage draws. */
  const [blockVisual, writeBlockVisual] = createSignal<BlockVisualKind>('placed')
  /** The resolved block library the stage drew from: terrain textures and geometries. */
  const [blockLibrary, setBlockLibrary] = createSignal<WorldBlockLibrary | null>(null)
  /** The image file of each texture reference (`textures/blocks/lamp`) the block's materials name. */
  const [blockTextureFiles, setBlockTextureFiles] = createSignal<Record<string, string>>({})
  const [neighbourhood, writeNeighbourhood] = createSignal<NeighbourKind>('none')
  const [cullingReport, setCullingReport] = createSignal<{
    culled: number
    skipped: number
  } | null>(null)
  /** The block as last resolved: its geometry, culling rules and default material. */
  let blockShape: {
    geometry: GeometryEntry
    rules: CullingRule[]
    texture: string | null
    material: string | null
  } | null = null
  /** Counts the draws of the block as resolved, so that an earlier one doesn't replace a later one. */
  let blockDraws = 0
  let neighbourRequest = 0

  /** Drop what the last file's block resolved to, so another file never draws its materials. */
  function forgetBlock() {
    setBlockDefinition(null)
    writeBlockStateValues({})
    setBlockContext(null)
    setBlockPermutations([])
    setBlockDocument(null)
    setBlockLibrary(null)
    setBlockTextureFiles({})
    blockShape = null
  }

  /**
   * Fill the 3×3×3 stage around the block with `kind`, the block and its
   * copies drawn with the faces its culling rules hide against that
   * neighbour, as the game culls them.
   */
  async function showNeighbourhood(kind: NeighbourKind) {
    const context = props.context
    const shape = blockShape
    const request = ++neighbourRequest
    passes.setNeighbours(null)
    reportMissing('neighbours', [])
    if (!context || !shape) return passes.drawPasses()
    const generation = viewerSession.generation()
    const isCurrent = () => request === neighbourRequest && viewerSession.isCurrent(generation)
    const vanilla = kind === 'stone' || kind === 'glass' ? VANILLA_NEIGHBOURS[kind] : null
    const selfOpaque = shape.material === 'entity'
    const neighbour =
      kind === 'none'
        ? null
        : vanilla
          ? { opaque: vanilla.opaque, same: false }
          : { opaque: selfOpaque, same: true }
    const culled = cullBlockGeometry(shape.geometry, shape.rules, neighbour)
    setCullingReport(neighbour ? { culled: culled.culled, skipped: culled.skipped } : null)
    await scene.applyGeometry(culled.geometry, shape.texture, generation)
    if (!isCurrent() || kind === 'none') return passes.drawPasses()
    const texturePath = vanilla
      ? ((
          await Promise.resolve(context.requestTextureFiles?.([vanilla.texture]) ?? [null]).catch(
            () => [null]
          )
        )[0] ?? null)
      : shape.texture
    const texture = await resolveTextureUrl(texturePath)
    if (isCurrent() && vanilla && !texture.loadedPath)
      reportMissing('neighbours', [missingTexture(vanilla.texture)])
    if (!isCurrent() || !texture.loadedPath) {
      texture.asset?.release()
      return passes.drawPasses()
    }
    const geometry = vanilla ? fullBlockGeometry() : culled.geometry
    const cells: [number, number, number][] = []
    for (const y of [-1, 0, 1])
      for (const x of [-1, 0, 1])
        for (const z of [-1, 0, 1]) if (x || y || z) cells.push([x * 16, y * 16, z * 16])
    passes.setNeighbours({
      passes: cells.map(offset => ({
        controller: `#neighbour:${offset.join(',')}`,
        geometry,
        textureUrls: [texture.url],
        material: vanilla ? vanilla.material : shape.material,
        offset
      })),
      assets: texture.asset ? [texture.asset] : []
    })
    passes.drawPasses()
  }

  /** The block's culling rules (`minecraft:geometry`'s `culling`), or none. */
  async function loadCullingRules(
    context: ModelPreviewContext,
    components: Record<string, unknown> | null
  ): Promise<CullingRule[]> {
    const geometry = components?.['minecraft:geometry']
    const id =
      geometry && typeof geometry === 'object' ? (geometry as { culling?: unknown }).culling : null
    if (typeof id !== 'string') return []
    const [path] = await context
      .requestLightningFind({ fileType: 'blockCulling', cacheKey: 'identifier', matches: [id] })
      .catch(() => [] as string[])
    if (!path) return []
    const document = await readJson(context, path)
    return cullingRules(document)
  }

  /** The model and materials the block's permutations pick for `values`, published for the panels. */
  async function resolveBlockLook(
    values: Record<string, BlockStateValue>,
    isCurrent: () => boolean
  ) {
    const context = props.context
    const block = blockDefinition()
    if (!context || !block) return null
    const { library } = await loadWorldBlockLibrary(context)
    if (!isCurrent()) return null
    setBlockLibrary(library)
    const placed = { name: block.identifier, states: values, version: 0 }
    setBlockPermutations(matchBlockPermutations(placed, library))
    const model = resolveCustomBlockModel(placed, library, untrack(blockVisual))
    if (!model) return null
    const references = [
      ...new Set(Object.values(model.materials).map(material => material.texture))
    ]
    const files = await Promise.resolve(context.requestTextureFiles?.(references) ?? null).catch(
      () => null
    )
    if (!isCurrent()) return null
    reportMissing(
      'block',
      files ? references.filter((_, index) => !files[index]).map(path => missingTexture(path)) : []
    )
    const textureFiles = Object.fromEntries(
      references.flatMap((reference, index) =>
        files?.[index] ? [[reference, files[index]] as const] : []
      )
    )
    setBlockTextureFiles(textureFiles)
    const materials = blockPreviewContext(block.identifier, model, textureFiles)
    setBlockContext(materials)
    return { context, library, placed, model, materials }
  }

  /**
   * Read the block as it opens and draw its materials on the model shown:
   * the same textures, render methods and shading an edit of the block draws.
   * `keep` holds on to the states already chosen.
   */
  async function openBlock(keep = false) {
    const generation = viewerSession.generation()
    const draws = blockDraws
    await loadBlockDefinition(keep)
    const isCurrent = () => viewerSession.isCurrent(generation) && draws === blockDraws
    if (!isCurrent()) return
    const look = await resolveBlockLook(untrack(blockStateValues), isCurrent).catch(() => null)
    // A model still loading reads the materials when it is drawn.
    const drawn = drawnGeometryNow()
    if (!look || !drawn) return
    if (!viewerSession.snapshot()) scene.updateLater('material')
    else
      await scene.applyGeometry(
        drawn,
        props.textureOverride ?? selectedTexture() ?? null,
        generation
      )
  }

  /**
   * Draw the block with the model its permutations pick for `values`, its
   * material instances' textures and render methods.
   */
  async function applyBlockState(values: Record<string, BlockStateValue>) {
    const draw = ++blockDraws
    const generation = viewerSession.generation()
    const isCurrent = () => draw === blockDraws && viewerSession.isCurrent(generation)
    const look = await resolveBlockLook(values, isCurrent)
    if (!look) return
    const { context, library, placed, model, materials: blockMaterials } = look
    const texture =
      blockMaterials.materialTexturePaths?.default ??
      Object.values(blockMaterials.materialTexturePaths ?? {})[0] ??
      null
    const rules = await loadCullingRules(context, resolvedBlockComponents(placed, library))
    if (!isCurrent()) return
    blockShape = {
      geometry: model.geometry as GeometryEntry,
      rules,
      texture,
      material: blockMaterials.materials?.default ? String(blockMaterials.materials.default) : null
    }
    setLoadedFormat(model.geometryFormat ?? null)
    setBlockDrawsOther(
      !!props.geometryOverride &&
        model.geometry.description?.identifier !== props.geometryOverride.description?.identifier
    )
    if (untrack(neighbourhood) !== 'none') await showNeighbourhood(untrack(neighbourhood))
    else await scene.applyGeometry(model.geometry as GeometryEntry, texture, generation)
  }

  /**
   * A block file's declared states, read when its preview mounts and again
   * after the studio writes it (`keep` the chosen values that still fit).
   */
  async function loadBlockDefinition(keep = false) {
    const context = props.context
    if (!context || modelPreviewSeedKindForPath(props.path) !== 'block') return
    const document = await readJson(context, props.path)
    const declared = blockStates(document)
    if (!declared.identifier) return
    setBlockDocument(document)
    setBlockDefinition({ identifier: declared.identifier, states: declared.states })
    const values = defaultBlockStateValues(declared.states)
    if (keep)
      for (const state of declared.states) {
        const chosen = untrack(blockStateValues)[state.name]
        if (chosen !== undefined && state.values.includes(chosen)) values[state.name] = chosen
      }
    writeBlockStateValues(values)
  }

  /** Read the block file again and redraw it, keeping the chosen states and look. */
  async function reloadBlock() {
    await loadBlockDefinition(true)
    await applyBlockState(untrack(blockStateValues))
  }

  return {
    forgetBlock,
    openBlock,
    reloadBlock,
    exposed: {
      /** What fills the stage around the block, and what its culling rules hid there. */
      neighbourhood: () => neighbourhood(),
      cullingReport: () => cullingReport(),
      setNeighbourhood: async (kind: NeighbourKind) => {
        writeNeighbourhood(kind)
        await showNeighbourhood(kind)
      },
      blockStates: (): BlockStateDefinition[] => blockDefinition()?.states ?? [],
      blockStateValues: () => blockStateValues(),
      /** The block's permutations under the chosen states, in file order. */
      blockPermutations: () => blockPermutations(),
      setBlockStateValues: async (values: Record<string, BlockStateValue>) => {
        writeBlockStateValues(values)
        await applyBlockState(values)
      },
      /** The block file as parsed, or null for other files. */
      blockDocument: () => blockDocument(),
      /** The block's file, when the studio may change it. */
      blockFile: () =>
        blockDefinition() && props.context?.writeText && !props.path.startsWith('__vanilla__/')
          ? props.path
          : null,
      /** Which look of the block the stage draws: placed, as an item, or inside another block. */
      blockVisual: () => blockVisual(),
      /** Draw the block's look as the game resolves it, under the chosen states. */
      setBlockVisual: async (kind: BlockVisualKind) => {
        writeBlockVisual(kind)
        await applyBlockState(untrack(blockStateValues))
      },
      /** A condition on the block's states as they are chosen now, or null when it does not evaluate. */
      evaluateBlock: (expression: string | boolean | null | undefined): boolean | null =>
        blockConditionHolds(expression, {
          name: blockDefinition()?.identifier ?? '',
          states: blockStateValues(),
          version: 0
        }),
      /** Terrain texture short names to the references (`textures/blocks/lamp`) they name, not files. */
      terrainTextures: (): Record<string, string> => blockLibrary()?.textures ?? {},
      /** The image file of a terrain texture the drawn block uses, or null. */
      terrainTextureFile: (name: string): string | null => {
        const reference = terrainReference(name, blockLibrary()?.textures ?? {})
        return blockTextureFiles()[reference] ?? null
      },
      /**
       * The material instances the stage draws, by the names faces use; null
       * while a block's are not known yet.
       */
      drawnMaterialInstances: (): string[] | null => {
        const materials = subject.materialsOf(subject.selectedGeometry())
        if (materials)
          return [
            ...new Set([
              ...Object.keys(materials.materials),
              ...Object.keys(materials.materialTexturePaths ?? {})
            ])
          ]
        return modelPreviewSeedKindForPath(props.path) === 'block' ? null : []
      },
      /** Geometry identifiers a block can draw: the library's and the two built-in shapes. */
      blockGeometries: (): string[] => [
        'minecraft:geometry.full_block',
        'minecraft:geometry.cross',
        ...Object.keys(blockLibrary()?.geometries ?? {}).sort()
      ]
    }
  }
}
export type PreviewBlock = ReturnType<typeof createPreviewBlock>
