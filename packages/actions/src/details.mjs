/** What the build tells the preview besides its files: `salp-preview.json`.
 *
 * The build ran the pull request's code, so the preview reads these numbers as
 * untrusted: `parseDetails` returns only counts, known file names and plain words. */
import { readFileSync, statSync } from 'node:fs'

export const DETAILS = 'salp-preview.json'
export const MAX_DETAILS = 64 * 1024
const MAX_KINDS = 40

/** The small part of `salp-ci.json` that a comment shows. */
export function previewDetails(report) {
  return {
    version: 1,
    check: report.check && {
      errors: report.check.errors,
      warnings: report.check.warnings
    },
    exportFailed: Boolean(report.error),
    exports: report.exports.map(({ file, bytes, baseBytes }) => ({
      // Artifacts have no folders.
      file: file.split('/').pop(),
      bytes,
      baseBytes
    })),
    changes: report.changes?.kinds.slice(0, MAX_KINDS) ?? null
  }
}

const count = (value, max = 1e6) =>
  Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined

/** Details with everything unexpected left out, or nothing. */
export function parseDetails(text) {
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return undefined
  }
  if (data?.version !== 1) return undefined
  const errors = count(data.check?.errors)
  const warnings = count(data.check?.warnings)
  const list = value => (Array.isArray(value) ? value.slice(0, MAX_KINDS) : [])
  const sizes = new Map()
  for (const item of list(data.exports)) {
    const base = count(item?.baseBytes, Number.MAX_SAFE_INTEGER)
    const bytes = count(item?.bytes, Number.MAX_SAFE_INTEGER)
    if (typeof item?.file === 'string' && base !== undefined && bytes !== undefined)
      sizes.set(item.file, bytes - base)
  }
  return {
    check: errors === undefined || warnings === undefined ? undefined : { errors, warnings },
    exportFailed: data.exportFailed === true,
    sizes,
    changes: Array.isArray(data.changes)
      ? list(data.changes).flatMap(item => {
          const [added, modified, removed] = [item?.added, item?.modified, item?.removed].map(n =>
            count(n)
          )
          const known = [added, modified, removed].every(n => n !== undefined)
          return known && /^[A-Z][A-Za-z ]{0,39}$/.test(item.kind)
            ? [{ kind: item.kind, added, modified, removed }]
            : []
        })
      : undefined
  }
}

export function readDetails(path) {
  return path && statSync(path).size <= MAX_DETAILS
    ? parseDetails(readFileSync(path, 'utf8'))
    : undefined
}
