/**
 * Load an entity's resting state (model-viewer's `resolveEntityState`) from
 * the files the preview loader reads: unsaved buffers, then the project, then
 * vanilla. Model Studio's preview poses entities with it.
 */
import { resolveEntityState, type EntityState } from '@salplabs/model-viewer/core'

type EntityStateQuery = {
  readText(path: string): Promise<string>
  /** The shared JSONC parser. */
  parseJsonc(text: string): Promise<unknown>
  requestLightningFind(params: {
    fileType: string
    cacheKey: string
    matches: string[]
    fetchAll?: boolean
  }): Promise<string[]>
}

/** Definition files read together before checking which ids are still missing. */
const READ_WINDOW = 8

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * Definition files the caller already resolved for the owner, such as the
 * project index's animation paths on a model owner. They are searched first;
 * an id none of them defines falls back to a lookup by identifier.
 */
type EntityStatePaths = {
  /** Clip files the owner binds. */
  animationPaths?: readonly string[]
  animationControllerPaths?: readonly string[]
  renderControllerPaths?: readonly string[]
}

/** The resting state of the client entity or attachable at `ownerPath`. */
export async function loadEntityState(
  query: EntityStateQuery,
  ownerPath: string,
  paths: EntityStatePaths = {}
): Promise<EntityState> {
  const documents = new Map<string, Promise<Json>>()
  const read = (path: string) => {
    let document = documents.get(path)
    if (!document)
      documents.set(
        path,
        (document = query
          .readText(path)
          .then(text => query.parseJsonc(text))
          .then(
            value => (isObject(value) ? value : {}),
            () => ({})
          ))
      )
    return document
  }
  const find = (fileType: string, matches: string[]) =>
    query
      .requestLightningFind({ fileType, cacheKey: 'identifier', matches, fetchAll: true })
      .catch(() => [] as string[])
  /** Each of `ids` the files at `paths` define under their `root` object; earlier files win. */
  const collect = async (
    paths: readonly string[],
    root: string,
    ids: readonly string[] | undefined,
    into: Record<string, unknown>
  ) => {
    for (let start = 0; start < paths.length; start += READ_WINDOW) {
      if (ids?.every(id => id in into)) break
      for (const document of await Promise.all(paths.slice(start, start + READ_WINDOW).map(read))) {
        const entries = document[root]
        if (!isObject(entries)) continue
        for (const id of ids ?? Object.keys(entries))
          if (!(id in into) && entries[id] !== undefined) into[id] = entries[id]
      }
    }
    return into
  }
  /** Definitions by id: the known files first, then one lookup for the rest. */
  const definitions = async (
    known: readonly string[],
    fileType: string,
    root: string,
    ids: readonly string[]
  ) => {
    const found = await collect(known, root, ids, {})
    const missing = ids.filter(id => !(id in found))
    return missing.length ? collect(await find(fileType, missing), root, missing, found) : found
  }
  const animationPaths = paths.animationPaths ?? []
  const owner = await read(ownerPath)
  const body = Object.values(owner).find(isObject)
  const controllerPaths = paths.animationControllerPaths ?? []
  const controllers: Json = {}
  let nextWindow = 0
  let windowRead: Promise<void> | undefined
  return resolveEntityState(body?.description, {
    animationController: async id => {
      // Concurrent lookups share the current window. Later waves can
      // use earlier definitions without restarting from the first file.
      while (!(id in controllers) && nextWindow < controllerPaths.length) {
        windowRead ??= collect(
          controllerPaths.slice(nextWindow, nextWindow + READ_WINDOW),
          'animation_controllers',
          undefined,
          controllers
        ).then(() => {
          nextWindow += READ_WINDOW
          windowRead = undefined
        })
        await windowRead
      }
      if (id in controllers) return controllers[id]
      return (await definitions([], 'clientAnimationController', 'animation_controllers', [id]))[id]
    },
    renderController: async id =>
      (
        await definitions(
          paths.renderControllerPaths ?? [],
          'renderController',
          'render_controllers',
          [id]
        )
      )[id],
    animations: ids => definitions(animationPaths, 'clientAnimation', 'animations', ids)
  })
}

/**
 * The texture path of an owner's that the render controller's texture
 * reference names (`textures/entity/villager2/villager`), or undefined. A
 * resource pack at the project root has no folder before `textures/`.
 */
export function restingTexturePath(
  texturePaths: readonly string[] | undefined,
  reference: string | null | undefined
): string | undefined {
  if (!reference) return undefined
  return texturePaths?.find(path => {
    const stem = path.replace(/\.(?:png|tga|jpe?g)$/i, '')
    return stem === reference || stem.endsWith(`/${reference}`)
  })
}
