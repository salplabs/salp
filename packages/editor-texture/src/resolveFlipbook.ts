import { buildResolvedFlipbook, heuristicFlipbookEntry, type ResolvedFlipbook } from './flipbook'
import {
  flipbookEntryMatches,
  flipbookJsonPathFor,
  normalizeTexturePath,
  type FlipbookEntry
} from './flipbookFile'

type FlipbookResolveQuery = {
  requestLightningFind?: (params: {
    fileType: string
    cacheKey: string
    matches: string[]
    fetchAll?: boolean
  }) => Promise<string[]>
  readText: (path: string) => Promise<string>
  parseJsonc?: (source: string) => unknown | Promise<unknown>
  /** Read parsed JSON directly from an open document's shared tape, if already open. */
  readOpenJson?: (path: string) => unknown | Promise<unknown>
}

type FlipbookResolveResult = {
  /** All matching flipbook definitions for this texture path. */
  matches: ResolvedFlipbook[]
  /** Preferred match (first or explicitly selected). */
  active: ResolvedFlipbook | null
}

async function parseFlipbookFile(
  source: string,
  parseJsonc?: FlipbookResolveQuery['parseJsonc']
): Promise<FlipbookEntry[]> {
  let parsed: unknown
  try {
    parsed = parseJsonc ? await parseJsonc(source) : JSON.parse(source)
  } catch (error) {
    if (parseJsonc) throw error
    parsed = JSON.parse(source)
  }
  if (!Array.isArray(parsed)) {
    throw new Error('flipbook_textures.json must be a JSON array.')
  }
  return parsed as FlipbookEntry[]
}

function isFlipbookEntry(value: unknown): value is FlipbookEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as FlipbookEntry).flipbook_texture === 'string'
  )
}

/**
 * The flipbook entries that animate a texture. The layered index answers
 * which flipbook files name the texture (its `texturePath` values are the
 * resolved image paths, project over vanilla); only those are read. A
 * texture no file names gets a heuristic strip layout, to be written to its
 * pack's flipbook file.
 */
export async function resolveFlipbookForTexture(
  texturePath: string,
  imageWidth: number,
  imageHeight: number,
  query: FlipbookResolveQuery
): Promise<FlipbookResolveResult> {
  const matches: ResolvedFlipbook[] = []
  let jsonPaths: string[] = []
  try {
    jsonPaths =
      (await query.requestLightningFind?.({
        fileType: 'flipbookTexture',
        cacheKey: 'texturePath',
        matches: [texturePath],
        fetchAll: true
      })) ?? []
  } catch {
    // Flipbook metadata is optional. A cache/index failure must not prevent
    // ordinary textures (including pack icons outside textures/) opening.
  }
  const files = await Promise.all(
    [...new Set(jsonPaths)].map(async jsonPath => {
      try {
        const open = query.readOpenJson ? await query.readOpenJson(jsonPath) : undefined
        if (Array.isArray(open)) return { jsonPath, entries: open as FlipbookEntry[] }
        const source = await query.readText(jsonPath)
        return { jsonPath, entries: await parseFlipbookFile(source, query.parseJsonc) }
      } catch {
        return null // Skip unreadable or invalid flipbook files.
      }
    })
  )
  for (const file of files) {
    if (!file) continue
    const { jsonPath, entries } = file
    try {
      entries.forEach((entry, entryIndex) => {
        if (!isFlipbookEntry(entry) || !flipbookEntryMatches(entry, texturePath, jsonPath)) return
        matches.push(
          buildResolvedFlipbook(entry, imageWidth, imageHeight, {
            jsonPath,
            entryIndex,
            heuristic: false
          })
        )
      })
    } catch {
      // Skip a file with a malformed entry, keeping the matches before it.
    }
  }

  if (matches.length === 0) {
    const heuristicEntry = heuristicFlipbookEntry(imageWidth, imageHeight)
    if (heuristicEntry) {
      heuristicEntry.flipbook_texture = normalizeTexturePath(texturePath)
      matches.push(
        buildResolvedFlipbook(heuristicEntry, imageWidth, imageHeight, {
          jsonPath: flipbookJsonPathFor(texturePath),
          entryIndex: -1,
          heuristic: true
        })
      )
    }
  }

  return {
    matches,
    active: matches[0] ?? null
  }
}
