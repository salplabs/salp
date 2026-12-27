/**
 * Legacy `child:parent` geometries may inherit from a parent another file
 * defines (vanilla's sheep and its shorn base). This resolves every parent a
 * document names but lacks, through the shared file lookups, into the
 * lookup `geometryEntryFromValue` takes.
 */
import {
  externalGeometryParents,
  geometryParentLookup,
  type GeometryParentLookup
} from '@salpland/editor-model'

type GeometryParentQuery = {
  readText(path: string): Promise<string>
  requestLightningFind(params: {
    fileType: string
    cacheKey: string
    matches: string[]
    fetchAll?: boolean
  }): Promise<string[]>
  parseJsonc(text: string): unknown | Promise<unknown>
}

/** A lookup over the parents `value` names, and theirs in turn; never throws. */
export async function loadGeometryParents(
  query: GeometryParentQuery,
  value: unknown
): Promise<GeometryParentLookup> {
  const documents = new Map<string, unknown>()
  const requested = new Set<string>()
  let pending = externalGeometryParents(value)
  while (pending.length) {
    const ids = pending.filter(id => !requested.has(id))
    for (const id of ids) requested.add(id)
    await Promise.all(
      ids.map(async id => {
        const [path] = await query
          .requestLightningFind({ fileType: 'geometry', cacheKey: 'identifier', matches: [id] })
          .catch(() => [] as string[])
        if (!path) return
        const text = await query.readText(path).catch(() => null)
        if (text == null) return
        const parsed = await Promise.resolve()
          .then(() => query.parseJsonc(text))
          .catch(() => null)
        if (parsed && typeof parsed === 'object') documents.set(id, parsed)
      })
    )
    pending = ids.flatMap(id => externalGeometryParents(documents.get(id)))
  }
  return geometryParentLookup(id => documents.get(id))
}
