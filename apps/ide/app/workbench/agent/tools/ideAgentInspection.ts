import { requestSymbolReferences } from '@salplabs/ide-runtime/browser'
import type { FeatureGroup, LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import type { ProjectOperation } from '~/project/projectOperation'
import type { AgentInspectionHost, FeatureInspection } from './inspectionTools'
import { projectPath } from '../projectPaths'

export function createAgentInspectionHost(options: {
  capture(ownsRequest?: () => boolean): ProjectOperation
  connection(): LanguageServerConnection | null
  synchronize?(): void
  captureIndex?(): { revision: number; isCurrent(): boolean } | null
  features?(): Promise<{
    groups: FeatureGroup[]
    revision: string
    imports: FeatureInspection['imports']
  }>
}): AgentInspectionHost {
  function capture() {
    options.synchronize?.()
    const connection = options.connection(),
      index = options.captureIndex?.()
    if (!connection || (options.captureIndex && !index))
      throw new Error('Project language analysis is not ready. Retry after indexing.')
    const operation = options.capture(
      () => options.connection() === connection && (!index || index.isCurrent())
    )
    const storage = operation.controller.storageRevision
    return {
      connection,
      operation,
      current: () => operation.isCurrent() && operation.controller.storageRevision === storage
    }
  }
  return {
    async feature(path, offset, limit, revision) {
      const { connection, operation, current } = capture()
      const scoped = options.capture(current)
      await scoped.run(() => connection.ready)
      const before = await scoped.run(() => connection.query({ type: 'projectRevision' }))
      if (before.type !== 'projectRevision')
        throw new Error('Project revision query returned an incompatible response.')
      const result = options.features
        ? await scoped.run(options.features)
        : await scoped.run(async () => {
            const reply = await connection.query({ type: 'featureGroups' })
            if (reply.type !== 'featureGroups')
              throw new Error('Feature analysis returned an incompatible response.')
            return {
              groups: reply.groups,
              revision: String(operation.controller.storageRevision),
              imports: 'unavailable' as const
            }
          })
      const acceptedRevision = `${before.revision}:${result.revision}`
      if (revision !== undefined && revision !== acceptedRevision)
        throw new Error('Feature continuation is stale; restart at offset 0.')
      const entries = result.groups
        .filter(group => group.members.some(member => member.path === path))
        .flatMap(group =>
          group.members.map(member => ({
            seedPath: group.seedPath ?? null,
            identifier: group.seedIdentifier ?? null,
            member
          }))
        )
        .sort(
          (a, b) =>
            (a.seedPath ?? '').localeCompare(b.seedPath ?? '') ||
            a.member.path.localeCompare(b.member.path)
        )
      if (entries.some(entry => !projectPath(entry.member.path)))
        throw new Error('Feature analysis returned a member outside the project.')
      offset = Math.min(offset, entries.length)
      const selected = entries.slice(offset, offset + limit)
      const rows = []
      let size = 0
      for (const entry of selected) {
        const missing = !(await scoped.run(() => operation.fs.exists(entry.member.path)))
        const row = { ...entry, missing }
        const bytes = JSON.stringify(row).length
        if (size + bytes > 55_000) break
        rows.push(row)
        size += bytes
      }
      if (selected.length && !rows.length)
        throw new Error('Feature member exceeds the result budget. Narrow the inspection path.')
      const after = await scoped.run(() => connection.query({ type: 'projectRevision' }))
      if (after.type !== 'projectRevision' || after.revision !== before.revision)
        throw new Error('Project sources changed during feature inspection. Retry from offset 0.')
      const end = offset + rows.length
      return {
        entries: rows,
        total: entries.length,
        offset,
        nextOffset: end < entries.length ? end : null,
        revision: acceptedRevision,
        imports: result.imports
      }
    },
    async references(path, line, column, offset, limit, fallback, revision) {
      const { connection, current } = capture()
      const operation = options.capture(current)
      return operation.run(() =>
        requestSymbolReferences(
          connection,
          {
            path,
            position: { line: line - 1, character: column - 1 },
            allowTextFallback: fallback,
            offset,
            limit,
            ...(revision === undefined ? {} : { expectedRevision: revision })
          },
          operation.signal
        )
      )
    }
  }
}
