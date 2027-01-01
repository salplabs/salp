import { parseGeometryDocument, type GeometryDocument } from '@salplabs/editor-model'
import { valueOf } from '@salplabs/json-source/tape'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import type { ModelResource } from '../../modelEditorResource'
import { canonicalModelSource } from '../../modelResourceSources'

/**
 * Where a file's geometry `identifier` is (a legacy `child:parent` by its
 * own name), so an entity or block opens on the geometry it draws rather
 * than the file's first; the first when the file does not have it.
 */
export function geometryIndexOf(
  document: { geometries: readonly { description: { identifier?: string } }[] },
  identifier: string | null | undefined
): number {
  if (!identifier) return 0
  const index = document.geometries.findIndex(
    geometry => geometry.description.identifier?.split(':')[0] === identifier.split(':')[0]
  )
  return Math.max(0, index)
}

/** A geometry with no bones, named after its file (`dragon.geo.json` → `geometry.dragon`). */
export function blankGeometrySource(path: string): string {
  const name =
    (path.split('/').pop() ?? 'model')
      .replace(/\.geo\.json$|\.json$/i, '')
      .replace(/[^a-z0-9_.]/gi, '_')
      .toLowerCase() || 'model'
  return `${JSON.stringify(
    {
      format_version: '1.12.0',
      'minecraft:geometry': [
        {
          description: {
            identifier: `geometry.${name}`,
            texture_width: 64,
            texture_height: 64,
            visible_bounds_width: 2,
            visible_bounds_height: 2,
            visible_bounds_offset: [0, 1, 0]
          },
          bones: []
        }
      ]
    },
    null,
    2
  )}\n`
}

/** What `promise` resolves to, or `fallback` if that takes too long. */
export async function settle<T>(promise: Promise<T>, fallback: T, timeoutMs = 2500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>(resolve => {
        timer = setTimeout(() => resolve(fallback), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Reads a geometry as its open document has it, or else from the project. `text` is the text of
 * the file, and stays the saved version when an empty file is shown as a blank geometry.
 */
export async function readGeometry(
  path: string,
  context: ModelPreviewContext | null | undefined,
  resource: ModelResource | null | undefined
): Promise<{ document: GeometryDocument; text: string }> {
  const text = (await canonicalModelSource(resource, path)) ?? (await context?.readText(path))
  if (text === undefined) throw new Error('The geometry source is not available.')
  // A new, empty file (New file) starts as a blank geometry named after it.
  if (/^\s*(\{\s*\}\s*)?$/.test(text))
    return { document: parseGeometryDocument(JSON.parse(blankGeometrySource(path)))!, text }
  const open = resource?.sourceDocument(path)?.document
  const parsed = open?.text.length
    ? valueOf(open, open)
    : context
      ? await context.parseJsonc(text)
      : JSON.parse(text)
  const document = parseGeometryDocument(parsed)
  if (!document)
    throw new Error(
      'No editable minecraft:geometry entries were found. Files under models/ are opened as geometry; move particle or other files to their own folder.'
    )
  return { document, text }
}
