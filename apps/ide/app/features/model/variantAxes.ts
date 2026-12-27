/**
 * The variants an entity can show, as a grid's two axes: rows from the
 * first render controller array a query indexes (`Array.coats[query.variant]`
 * → variant 0, 1, …), columns from the first yes/no query the entity reads
 * (`is_saddled` → off, on).
 */
import type { EntityState } from '@salpland/model-viewer/core'
import { entityQueries, queryKind, type ScenarioValues } from './entityScenario'

type VariantAxis = { query: string; values: number[] }

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** Arrays a grid shows at most this many entries of. */
const MAX_ROWS = 8
const INDEX = /\barray\.([\w.]+)\s*\[\s*(?:query|q)\.(\w+)\s*\]/gi
/** Queries that move the entity, not dress it. */
const MOTION = new Set(['is_moving', 'is_on_ground', 'is_in_water', 'is_jumping', 'is_sprinting'])

export function variantAxes(entity: EntityState | null): {
  rows: VariantAxis | null
  columns: VariantAxis | null
} {
  let rows: VariantAxis | null = null
  for (const controller of Object.values(entity?.definition?.renderControllers ?? {})) {
    if (!isObject(controller) || rows) continue
    const groups = isObject(controller.arrays) ? Object.values(controller.arrays) : []
    const lengths = new Map<string, number>()
    for (const group of groups)
      if (isObject(group))
        for (const [name, list] of Object.entries(group))
          if (Array.isArray(list))
            lengths.set(name.toLowerCase().replace(/^array\./, ''), list.length)
    for (const match of JSON.stringify(controller).matchAll(INDEX)) {
      const count = lengths.get(match[1]!.toLowerCase())
      if (!count || count < 2) continue
      rows = {
        query: match[2]!.toLowerCase(),
        values: Array.from({ length: Math.min(MAX_ROWS, count) }, (_, index) => index)
      }
      break
    }
  }
  const toggle = entityQueries(entity)
    .map(query => query.name)
    .find(name => queryKind(name) === 'boolean' && !MOTION.has(name) && name !== rows?.query)
  return { rows, columns: toggle ? { query: toggle, values: [0, 1] } : null }
}

/** The scenario of each grid cell, row by row. */
export function variantCells(
  axes: { rows: VariantAxis | null; columns: VariantAxis | null },
  base: ScenarioValues = {}
): ScenarioValues[][] {
  const rows = axes.rows?.values ?? [null]
  const columns = axes.columns?.values ?? [null]
  return rows.map(row =>
    columns.map(column => ({
      ...base,
      ...(axes.rows && row !== null ? { [axes.rows.query]: row } : {}),
      ...(axes.columns && column !== null ? { [axes.columns.query]: column } : {})
    }))
  )
}
