import type { ModelAssetOwner, ModelAssets } from '@salplabs/ide-runtime/protocol'
import type { ModelPreviewSeedKind } from './modelKinds'
import {
  builtinBlockGeometry,
  isBuiltinBlockGeometryId,
  loadVanillaModelCatalog
} from '~/features/shared/vanillaModelCatalog'
import { resolveModelPreviewSeedKind } from './modelKinds'
import type {
  AnimationOwner,
  AttachablePreviewContext,
  GroupedGeometryEntry,
  ResolvedAnimationAssets,
  ResolvedGroupedPreviewAssets,
  ResolvedPreviewAssets
} from './types'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import { missingGeometries, type MissingAsset } from '~/workbench/preview/missingAssets'
import {
  geometryIdentifiersFromValue,
  parseGeometryJson,
  type GeometryEntry
} from '@salplabs/editor-model'

/**
 * The layered index answers which owners bind which assets, with final paths
 * (project over vanilla); nothing here resolves them again.
 */
export type ModelAssetQuery = {
  requestModelAssets: ModelPreviewContext['requestModelAssets']
  requestLightningFindMultiple: ModelPreviewContext['requestLightningFindMultiple']
  readText: ModelPreviewContext['readText']
  /** JSONC parse via `salp_json`. Optional in tests; falls back to `JSON.parse`. */
  parseJsonc?: ModelPreviewContext['parseJsonc']
  /** The shared feature loader: which owner shows a seed, project first, then vanilla. */
  requestFeatureVisual?: ModelPreviewContext['requestFeatureVisual']
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths.filter(Boolean))]
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function parser(query: ModelAssetQuery) {
  return query.parseJsonc ?? ((text: string) => JSON.parse(text))
}

function attachableContextFromDescription(
  description: Record<string, unknown>,
  ownerPath?: string
): AttachablePreviewContext {
  return {
    identifier: typeof description.identifier === 'string' ? description.identifier : null,
    materials: asRecord(description.materials),
    ...(ownerPath
      ? {
          materialTexturePaths: Object.fromEntries(
            Object.entries(asRecord(description.textures))
              .filter(([, value]) => typeof value === 'string')
              .map(([key, value]) => [key, attachableAssetPath(ownerPath, value as string)])
          )
        }
      : {})
  }
}

async function readAttachableDescription(
  query: ModelAssetQuery,
  path: string
): Promise<{ description: Record<string, unknown>; context: AttachablePreviewContext } | null> {
  try {
    const root = (await parser(query)(await query.readText(path))) as Record<string, unknown>
    const attachable = asRecord(root['minecraft:attachable'])
    const description = asRecord(attachable.description)
    return Object.keys(description).length > 0
      ? { description, context: attachableContextFromDescription(description, path) }
      : null
  } catch {
    return null
  }
}

function attachableAssetPath(ownerPath: string, reference: string): string {
  if (/^(?:[A-Za-z]:[\\/]|\/|(?:RP|BP)\/)/i.test(reference)) return reference
  const root = ownerPath.match(/^(.*?)(?:\/|\\)attachables(?:\/|\\)/i)?.[1]
  return root ? `${root}/${reference}` : reference
}

function pickPreferredId(geometryIds: string[], preferredId?: string | null): string | null {
  if (preferredId && geometryIds.includes(preferredId)) return preferredId
  return geometryIds[0] ?? null
}

function animationIdsFromDocument(value: unknown): string[] {
  const animations = asRecord(asRecord(value).animations)
  return Object.keys(animations).filter(Boolean)
}

type ResolvedOwner = {
  path: string
  kind: string
  geometryIds: string[]
  /** Geometry files in `geometryIds` order; null where no file declares the id. */
  geometryPaths: (string | null)[]
  texturePaths: string[]
  animationPaths: string[]
  missing: MissingAsset[]
  attachableContext?: AttachablePreviewContext
  /** Seed identifiers a fallback lookup admitted this owner for; absent for indexed owners. */
  answers?: string[]
}

/**
 * One owner as the layered index answered it; its paths are final. An
 * attachable also keeps its description for material context.
 */
async function completeOwner(
  query: ModelAssetQuery,
  owner: ModelAssetOwner
): Promise<ResolvedOwner> {
  const attachable =
    owner.kind === 'attachable' ? await readAttachableDescription(query, owner.path) : null
  return {
    path: owner.path,
    kind: owner.kind,
    geometryIds: owner.geometries.map(geometry => geometry.identifier),
    geometryPaths: owner.geometries.map(geometry => geometry.path ?? null),
    texturePaths: owner.texturePaths,
    animationPaths: owner.animationPaths,
    missing: missingGeometries(owner),
    ...(attachable ? { attachableContext: attachable.context } : {})
  }
}

type OwnerLookup = {
  fileTypes: string[]
  cacheKey: string
  /** Whether `owner` already answers the reverse lookup for `identifier`. */
  covers: (owner: ModelAssetOwner, identifier: string) => boolean
}

/** Reverse lookups for seeds that do not bind assets themselves. */
const OWNER_LOOKUP: Partial<Record<string, OwnerLookup>> = {
  // Owners do not report their own identifiers; a client entity answers the entity.
  entity: {
    fileTypes: ['clientEntity', 'attachable'],
    cacheKey: 'identifier',
    covers: owner => owner.kind === 'clientEntity'
  },
  geometry: {
    fileTypes: ['clientEntity', 'block', 'attachable'],
    cacheKey: 'geometryIdentifier',
    covers: (owner, identifier) =>
      owner.geometries.some(geometry => geometry.identifier === identifier)
  },
  clientAnimation: {
    fileTypes: ['clientEntity', 'attachable'],
    cacheKey: 'animationIdentifier',
    covers: (owner, identifier) => owner.animationIdentifiers.includes(identifier)
  }
}

const OWNER_KINDS = new Set(['clientEntity', 'block', 'attachable'])

/**
 * Identifiers a geometry or animation seed declares. Geometry reads the
 * document only on a cold index; animation files always merge the live
 * document so clips added since the last index pass still find their owners.
 */
async function seedIdentifiers(
  query: ModelAssetQuery,
  path: string,
  kind: string,
  assets: ModelAssets
): Promise<string[]> {
  const indexed = assets.seedIdentifiers
  if (kind !== 'clientAnimation' && (kind !== 'geometry' || indexed.length > 0)) return indexed
  try {
    const document = await parser(query)(await query.readText(path))
    return uniquePaths([
      ...(kind === 'geometry'
        ? geometryIdentifiersFromValue(document)
        : animationIdsFromDocument(document)),
      ...indexed
    ])
  } catch {
    return indexed
  }
}

/**
 * Model owners of `path`. Identifiers no indexed owner answers are looked up
 * through lightning, which falls back to vanilla per identifier. A seed the
 * index does not know is its own (empty) owner so source fallbacks still run.
 */
async function modelOwners(
  query: ModelAssetQuery,
  path: string,
  kind: string
): Promise<{ identifiers: string[]; owners: ResolvedOwner[] }> {
  const assets = await query.requestModelAssets(path)
  const identifiers = await seedIdentifiers(query, path, kind, assets)
  let owners = assets.owners
  if (owners.length === 0 && OWNER_KINDS.has(kind)) {
    owners = [
      {
        path,
        kind,
        geometries: [],
        texturePaths: [],
        animationIdentifiers: [],
        animationPaths: [],
        unresolvedAnimationIdentifiers: [],
        animationControllerPaths: [],
        renderControllerIdentifiers: [],
        renderControllerPaths: [],
        unresolvedRenderControllerIdentifiers: []
      }
    ]
  }
  const lookup = OWNER_LOOKUP[kind]
  const uncovered = lookup
    ? identifiers.filter(id => !owners.some(owner => lookup.covers(owner, id)))
    : []
  let admitted: { owner: ModelAssetOwner; answers: string[] }[] = []
  if (lookup && uncovered.length > 0) {
    const known = new Set(owners.map(owner => owner.path))
    const paths = uniquePaths(
      await query.requestLightningFindMultiple({
        fileTypes: lookup.fileTypes,
        cacheKey: lookup.cacheKey,
        matches: uncovered,
        fetchAll: true
      })
    ).filter(owner => !known.has(owner))
    const found = await Promise.all(paths.map(owner => query.requestModelAssets(owner)))
    admitted = found
      .flatMap(entry => entry.owners)
      .map(owner => ({
        owner,
        answers: uncovered.filter(id => lookup.covers(owner, id))
      }))
  }
  let all = [...owners.map(owner => ({ owner, answers: undefined })), ...admitted]
  // An entity previews its client entity; attachables only stand in when it has none.
  if (kind === 'entity' && all.some(({ owner }) => owner.kind === 'clientEntity'))
    all = all.filter(({ owner }) => owner.kind === 'clientEntity')
  return {
    identifiers,
    owners: await Promise.all(
      all.map(async ({ owner, answers }) => ({
        ...(await completeOwner(query, owner)),
        ...(answers ? { answers } : {})
      }))
    )
  }
}

function groupedOwner(owner: ResolvedOwner): AnimationOwner | null {
  const geometries: GroupedGeometryEntry[] = []
  owner.geometryIds.forEach((geometryId, index) => {
    const geometryPath = owner.geometryPaths[index]
    if (!geometryPath) return
    geometries.push({
      geometryId,
      geometryPath,
      texturePaths: [...owner.texturePaths],
      ...(owner.attachableContext ? { attachableContext: owner.attachableContext } : {})
    })
  })
  return geometries.length > 0 ? { clientEntityPath: owner.path, geometries } : null
}

function missingAssets(
  kind: string,
  identifiers: string[],
  owners: ResolvedOwner[]
): MissingAsset[] {
  // A geometry draws itself, whatever its owners lack.
  if (kind === 'geometry') return []
  if (kind === 'entity' && !owners.length)
    return identifiers.slice(0, 1).map(name => ({ kind: 'clientEntity', name }))
  return owners.flatMap(owner => owner.missing)
}

/**
 * Owners that bind `geometryId`, with their textures and animations combined.
 * A fallback owner counts only for the identifiers it was looked up for.
 */
function connectedToGeometry(owners: ResolvedOwner[], geometryId: string) {
  const binding = owners.filter(
    owner =>
      owner.geometryIds.includes(geometryId) &&
      (!owner.answers || owner.answers.includes(geometryId))
  )
  return {
    texturePaths: uniquePaths(binding.flatMap(owner => owner.texturePaths)),
    animationPaths: uniquePaths(binding.flatMap(owner => owner.animationPaths))
  }
}

function mergeGroupedGeometries(owners: AnimationOwner[]): GroupedGeometryEntry[] {
  const byId = new Map<string, GroupedGeometryEntry>()
  for (const owner of owners) {
    for (const geo of owner.geometries) {
      const existing = byId.get(geo.geometryId)
      if (!existing) {
        byId.set(geo.geometryId, {
          geometryId: geo.geometryId,
          geometryPath: geo.geometryPath,
          texturePaths: [...geo.texturePaths],
          ...(geo.attachableContext ? { attachableContext: geo.attachableContext } : {})
        })
        continue
      }
      existing.texturePaths = uniquePaths([...existing.texturePaths, ...geo.texturePaths])
      if (!existing.attachableContext && geo.attachableContext) {
        existing.attachableContext = geo.attachableContext
      }
    }
  }
  return [...byId.values()]
}

async function resolveFromGeometry(
  query: ModelAssetQuery,
  path: string,
  preferredGeometryId?: string | null
): Promise<ResolvedPreviewAssets | null> {
  const [{ identifiers, owners }, geometryText] = await Promise.all([
    modelOwners(query, path, 'geometry'),
    query.readText(path)
  ])
  const selectedId = pickPreferredId(identifiers, preferredGeometryId)
  // Only the identifier is read, and a legacy child keeps its base one
  // without its parent; the viewer resolves parents when it loads the bones.
  const geometry = await parseGeometryJson(geometryText, selectedId, parser(query))
  if (!geometry) return null
  const identifier = geometry.description?.identifier ?? selectedId
  const connected = identifier
    ? connectedToGeometry(owners, identifier)
    : { texturePaths: [], animationPaths: [] }
  return {
    geometryPath: path,
    geometryIdentifier: identifier,
    geometryIdentifiers: identifiers.length > 0 ? identifiers : identifier ? [identifier] : [],
    texturePath: connected.texturePaths[0] ?? null,
    texturePaths: connected.texturePaths,
    animationPaths: connected.animationPaths
  }
}

/**
 * Preview assets of an owner the layered index resolved, such as a
 * `FeatureVisual` model: its paths are final, so nothing is looked up again.
 * Null when its geometry has no file (engine-shaped armor and boats).
 */
export async function ownerPreviewAssets(
  query: Pick<ModelAssetQuery, 'readText' | 'parseJsonc'>,
  owner: ModelAssetOwner
): Promise<ResolvedPreviewAssets | null> {
  const geometry = owner.geometries.find(binding => binding.path)
  if (!geometry?.path) return null
  const attachable =
    owner.kind === 'attachable'
      ? await readAttachableDescription(query as ModelAssetQuery, owner.path)
      : null
  return {
    geometryPath: geometry.path,
    geometryIdentifier: geometry.identifier,
    geometryIdentifiers: owner.geometries.map(binding => binding.identifier),
    texturePath: owner.texturePaths[0] ?? null,
    texturePaths: owner.texturePaths,
    animationPaths: owner.animationPaths,
    ...(attachable ? { attachableContext: attachable.context } : {})
  }
}

/**
 * Resolve geometry + textures + animations for one preview selection.
 * `preferredGeometryId` is honored only when the seed's owner binds it.
 */
export async function resolvePreviewAssetsFromCache(
  query: ModelAssetQuery,
  path: string,
  seedKind?: ModelPreviewSeedKind | null,
  preferredGeometryId?: string | null
): Promise<ResolvedPreviewAssets | null> {
  const kind = seedKind ?? (await resolveModelPreviewSeedKind(path)) ?? 'geometry'
  if (kind === 'geometry') return resolveFromGeometry(query, path, preferredGeometryId)
  // Seeds that do not own a model (an entity, a spawn rule) preview the owner
  // the shared loader names, which falls back to vanilla's.
  let seed: { path: string; kind: typeof kind } = { path, kind }
  if (!OWNER_KINDS.has(kind) && query.requestFeatureVisual) {
    const visual = await query.requestFeatureVisual(path).catch(() => null)
    if (visual?.type === 'model' && OWNER_KINDS.has(visual.owner.kind))
      seed = { path: visual.owner.path, kind: visual.owner.kind as typeof kind }
  }
  const owner = (await modelOwners(query, seed.path, seed.kind)).owners[0]
  const selectedId = owner && pickPreferredId(owner.geometryIds, preferredGeometryId)
  const geometryPath = selectedId && owner.geometryPaths[owner.geometryIds.indexOf(selectedId)]
  if (!owner || !selectedId || !geometryPath) return null
  return {
    geometryPath,
    geometryIdentifier: selectedId,
    geometryIdentifiers: owner.geometryIds,
    texturePath: owner.texturePaths[0] ?? null,
    texturePaths: owner.texturePaths,
    animationPaths: owner.animationPaths,
    ...(owner.attachableContext ? { attachableContext: owner.attachableContext } : {})
  }
}

/**
 * Resolve grouped geometry/texture pairs for the model animation editor:
 * the client entities and attachables that play the file's clips.
 */
export async function resolveAnimationAssets(
  query: ModelAssetQuery,
  animationPath: string
): Promise<ResolvedAnimationAssets | null> {
  const { identifiers, owners } = await modelOwners(query, animationPath, 'clientAnimation')
  const grouped = owners.map(groupedOwner).filter((owner): owner is AnimationOwner => !!owner)
  return {
    animationPath,
    animationIds: identifiers,
    owners: grouped,
    geometries: mergeGroupedGeometries(grouped)
  }
}

/** Cold index: read `minecraft:geometry` from the block document when lightning has no ids. */
async function blockGeometryIdsFromSource(
  query: ModelAssetQuery,
  blockPath: string
): Promise<string[]> {
  try {
    const root = asRecord(await parser(query)(await query.readText(blockPath)))
    const components = asRecord(asRecord(root['minecraft:block']).components)
    const geometry = components['minecraft:geometry']
    if (typeof geometry === 'string' && geometry.length > 0) return [geometry]
    const identifier = asRecord(geometry).identifier
    return typeof identifier === 'string' && identifier.length > 0 ? [identifier] : []
  } catch {
    return []
  }
}

/**
 * Blocks without `minecraft:geometry`, or with a built-in vanilla shape, have no
 * pack geometry file. Synthesize the shape so their resolved textures still render.
 */
export async function resolveBuiltinBlockPreviewAssets(
  query: ModelAssetQuery,
  blockPath: string
): Promise<{ geometry: GeometryEntry; texturePaths: string[] } | null> {
  const owner = (await query.requestModelAssets(blockPath)).owners[0]
  let geometryIds = owner?.geometries.map(geometry => geometry.identifier) ?? []
  if (geometryIds.length === 0) geometryIds = await blockGeometryIdsFromSource(query, blockPath)
  const identifier =
    geometryIds.length === 0
      ? 'minecraft:geometry.full_block'
      : geometryIds.find(isBuiltinBlockGeometryId)
  if (!identifier) return null
  await loadVanillaModelCatalog()
  const geometry = builtinBlockGeometry(identifier)
  if (!geometry) return null
  return { geometry: geometry as GeometryEntry, texturePaths: owner?.texturePaths ?? [] }
}

/**
 * Resolve grouped geometry/texture pairs for model preview and entity-seed edit.
 * Geometry selection drives the texture list (union per geometry across owners).
 * Null when the file names nothing to draw; `missing` is what it names in vain.
 */
export async function resolveGroupedPreviewAssets(
  query: ModelAssetQuery,
  path: string,
  seedKind?: ModelPreviewSeedKind | null
): Promise<(ResolvedGroupedPreviewAssets & { missing: MissingAsset[] }) | null> {
  const kind = seedKind ?? (await resolveModelPreviewSeedKind(path))
  if (!kind) return null
  const { identifiers, owners } = await modelOwners(query, path, kind)
  const grouped =
    kind === 'geometry'
      ? identifiers.map(geometryId => ({
          clientEntityPath: path,
          geometries: [
            {
              geometryId,
              geometryPath: path,
              texturePaths: connectedToGeometry(owners, geometryId).texturePaths
            }
          ]
        }))
      : owners.map(groupedOwner).filter((owner): owner is AnimationOwner => !!owner)
  const geometries = mergeGroupedGeometries(grouped)
  const missing = missingAssets(kind, identifiers, owners)
  if (geometries.length === 0 && !missing.length) return null
  const attachableContext = geometries.find(entry => entry.attachableContext)?.attachableContext
  return {
    seedPath: path,
    seedKind: kind,
    owners: grouped,
    geometries,
    missing,
    ...(attachableContext ? { attachableContext } : {})
  }
}
