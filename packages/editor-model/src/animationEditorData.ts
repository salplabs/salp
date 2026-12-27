import {
  parseAnimationDocument,
  serializeAnimationDocument,
  type AnimationDocument
} from './animationEditor'
import { numericAnimationVector, validBezierHandles, type BezierKeyframes } from './animationBezier'

export function animationEditorDataPath(path: string): string {
  const encoded = path
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .map(part =>
      part === '.' || part === '..' ? part.replace(/\./g, '%2E') : encodeURIComponent(part)
    )
    .join('/')
  return `salp/animation-curves/${encoded}`
}

function normalized(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalized)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, normalized(entry)])
    )
  }
  return value
}

function sameSource(a: string, b: string): boolean {
  try {
    return JSON.stringify(normalized(JSON.parse(a))) === JSON.stringify(normalized(JSON.parse(b)))
  } catch {
    return false
  }
}

/** A sidecar owns the unbaked keys and handles, guarded by the exported source. */
export function serializeAnimationEditorData(
  document: AnimationDocument | null | undefined
): string | null {
  if (!document?.animations) return null
  const curves = Object.fromEntries(
    Object.entries(document.animations).flatMap(([id, clip]) => {
      const bones = Object.fromEntries(
        Object.entries(clip.bones).flatMap(([bone, channel]) => {
          const channels = Object.fromEntries(
            (['position', 'rotation', 'scale'] as const).flatMap(key => {
              const values = channel[key]
              const handles = Object.fromEntries(
                Object.entries(channel.editorBezier?.[key] ?? {}).filter(
                  ([stamp, handle]) =>
                    validBezierHandles(handle) &&
                    values &&
                    typeof values === 'object' &&
                    !Array.isArray(values) &&
                    numericAnimationVector(values[stamp])
                )
              )
              return Object.keys(handles).length ? [[key, handles]] : []
            })
          )
          return Object.keys(channels).length ? [[bone, channels]] : []
        })
      )
      return Object.keys(bones).length ? [[id, bones]] : []
    })
  )
  if (!Object.keys(curves).length && !document.editorDataPresent) return null
  return `${JSON.stringify(
    {
      version: 1,
      bakedSource: serializeAnimationDocument(document),
      authoredSource: serializeAnimationDocument(document, { bake: false }),
      curves
    },
    null,
    2
  )}\n`
}

/** External game-file edits invalidate saved handles instead of overwriting them. */
export async function restoreAnimationEditorData(
  document: AnimationDocument,
  source: string
): Promise<AnimationDocument> {
  const data: unknown = JSON.parse(source)
  if (!data || typeof data !== 'object') throw new Error('Invalid animation curve data.')
  const { version, bakedSource, authoredSource, curves } = data as Record<string, unknown>
  if (
    version !== 1 ||
    typeof bakedSource !== 'string' ||
    typeof authoredSource !== 'string' ||
    !curves ||
    typeof curves !== 'object' ||
    Array.isArray(curves)
  ) {
    throw new Error('Unsupported animation curve data.')
  }
  if (!sameSource(serializeAnimationDocument(document), bakedSource)) return document
  const authored = await parseAnimationDocument(authoredSource)
  for (const [id, rawBones] of Object.entries(curves)) {
    if (!rawBones || typeof rawBones !== 'object' || Array.isArray(rawBones))
      throw new Error('Invalid animation curve bones.')
    for (const [bone, rawChannels] of Object.entries(rawBones)) {
      const channel = authored.animations[id]?.bones[bone]
      if (!channel || !rawChannels || typeof rawChannels !== 'object' || Array.isArray(rawChannels))
        throw new Error('Invalid animation curve channel.')
      const entries = Object.entries(rawChannels).map(([key, rawKeys]) => {
        if (
          !['position', 'rotation', 'scale'].includes(key) ||
          !rawKeys ||
          typeof rawKeys !== 'object' ||
          Array.isArray(rawKeys)
        )
          throw new Error('Invalid animation curve keys.')
        const values = channel[key as 'position' | 'rotation' | 'scale']
        for (const [stamp, handles] of Object.entries(rawKeys)) {
          if (
            !Number.isFinite(Number(stamp)) ||
            !validBezierHandles(handles) ||
            !values ||
            typeof values !== 'object' ||
            Array.isArray(values) ||
            !numericAnimationVector(values[stamp])
          ) {
            throw new Error('Invalid animation curve handles.')
          }
        }
        return [key, rawKeys as BezierKeyframes]
      })
      channel.editorBezier = Object.fromEntries(entries)
    }
  }
  if (!sameSource(serializeAnimationDocument(authored), bakedSource))
    throw new Error('Animation curve data does not match its baked source.')
  authored.editorDataPresent = true
  return authored
}
