import type { FeatureGroup, SymbolReferencePage } from '@salplabs/ide-runtime/protocol'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import { projectPath } from '../projectPaths'

export type FeatureInspection = {
  groups: FeatureGroup[]
  revision: string
  imports: 'ready' | 'stale' | 'not-built' | 'unavailable'
  missing: string[]
}
export type AgentInspectionHost = {
  feature(
    path: string,
    offset: number,
    limit: number,
    revision?: string
  ): Promise<{
    entries: {
      seedPath: string | null
      identifier: string | null
      member: FeatureGroup['members'][number]
      missing: boolean
    }[]
    total: number
    offset: number
    nextOffset: number | null
    revision: string
    imports: FeatureInspection['imports']
  }>
  references(
    path: string,
    line: number,
    column: number,
    offset: number,
    limit: number,
    fallback: boolean,
    revision?: number
  ): Promise<SymbolReferencePage>
}
type InspectionOutput = ToolResult & {
  data?: {
    version: 1
    completeness: {
      complete: boolean
      returned: number
      total: number
      offset: number
      nextOffset?: number
      reason?: string
    }
  }
}
const error = (output: string): InspectionOutput => ({ ok: false, output })
const integer = (value: unknown, fallback: number, min: number, max: number): number | null =>
  value === undefined
    ? fallback
    : typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
      ? value
      : null

export async function executeInspectionTool(
  host: AgentInspectionHost | undefined,
  name: string,
  input: Record<string, unknown>
): Promise<InspectionOutput> {
  if (!host) return error('Semantic project inspection is unavailable in this workspace.')
  const path = typeof input.path === 'string' ? projectPath(input.path) : null
  if (!path || path.length > 2048) return error('path must be a project-relative file.')
  const offset = integer(input.offset, 0, 0, Number.MAX_SAFE_INTEGER),
    limit = integer(input.limit, 50, 1, 100)
  if (offset === null || limit === null)
    return error('offset must be a non-negative integer and limit must be between 1 and 100.')
  if (offset > 0 && input.revision === undefined)
    return error('Continuation requires the revision returned by the first page.')
  if (name === 'InspectFeature') {
    if (input.revision !== undefined && typeof input.revision !== 'string')
      return error('revision must be the string returned by InspectFeature.')
    const page = await host.feature(path, offset, limit, input.revision as string | undefined)
    const header = [
      `Feature membership for ${path}; revision ${page.revision}; imports ${page.imports}.`,
      'Coverage: resolved packSpider membership and saved-build imports when ready. Missing member files are reported below. Unresolved identifiers/relationships are not audited; no missing files does not prove complete wiring.'
    ]
    const rows = page.entries.map(
      entry =>
        `${entry.identifier ?? entry.seedPath ?? 'Feature'} | ${entry.member.path} [${entry.member.kind}; ${entry.member.role}]${entry.missing ? ' MISSING FILE' : ''}`
    )
    const complete = page.nextOffset === null
    const footer = complete
      ? `Returned ${rows.length} entries; ${page.total} available memberships.`
      : `Returned ${rows.length} of ${page.total} available memberships. Continue with offset ${page.nextOffset} and revision ${JSON.stringify(page.revision)}.`
    return {
      ok: true,
      output: [...header, ...rows, footer].join('\n'),
      data: {
        version: 1,
        completeness: {
          complete,
          returned: rows.length,
          total: page.total,
          offset: page.offset,
          ...(page.nextOffset === null ? {} : { nextOffset: page.nextOffset }),
          reason:
            'Complete refers only to available indexed memberships; unresolved semantic relationships are not audited.'
        }
      }
    }
  }
  const line = integer(input.line, -1, 1, Number.MAX_SAFE_INTEGER),
    column = integer(input.column, -1, 1, Number.MAX_SAFE_INTEGER)
  if (line === null || column === null || line < 1 || column < 1)
    return error('line and column must be 1-based integers; columns count UTF-16 code units.')
  if (input.allow_text_fallback !== undefined && typeof input.allow_text_fallback !== 'boolean')
    return error('allow_text_fallback must be a boolean.')
  const revision = integer(input.revision, 0, 0, Number.MAX_SAFE_INTEGER)
  if (revision === null)
    return error('revision must be the integer returned by FindSymbolReferences.')
  const page = await host.references(
    path,
    line,
    column,
    offset,
    limit,
    input.allow_text_fallback === true,
    input.revision === undefined ? undefined : revision
  )
  const rows = page.hits.map(
    hit =>
      `${hit.path}:${hit.range.start.line + 1}:${hit.range.start.character + 1}-${hit.range.end.line + 1}:${hit.range.end.character + 1} [${hit.provenance}]`
  )
  const footer =
    page.nextOffset === null
      ? `Returned ${rows.length} entries; ${page.total} available results.`
      : `Returned ${rows.length} of ${page.total}; continue with offset ${page.nextOffset} and revision ${page.revision}.`
  return {
    ok: page.kind !== 'unavailable',
    output: [
      `References to ${page.symbol ?? '(unavailable)'} [${page.kind}], project revision ${page.revision}.`,
      page.coverage,
      ...rows,
      footer
    ].join('\n'),
    data: {
      version: 1,
      completeness: {
        complete: page.complete,
        returned: rows.length,
        total: page.total,
        offset: page.offset,
        ...(page.nextOffset === null ? {} : { nextOffset: page.nextOffset }),
        reason: page.coverage
      }
    }
  }
}
