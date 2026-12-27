import type { ProjectCatalogEntry } from '@salpland/ide-runtime/protocol'

export function opfsEntry(id: string): ProjectCatalogEntry {
  return {
    id,
    name: id,
    origin: 'opfs',
    locationKey: `opfs:${id}`,
    createdAt: 1,
    lastOpenedAt: 1,
    permission: 'granted'
  }
}
