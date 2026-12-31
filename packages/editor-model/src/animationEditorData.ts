import {
  animationDocumentValue,
  parseAnimationDocument,
  parseAnimationValue,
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
export function animationEditorDataValue(document: AnimationDocument | null | undefined) {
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
  const authored = curveBones(document, curves)
  return {
    version: 2,
    authored: animationDocumentValue(authored, { bake: false }).animations,
    curves
  }
}

function curveBones(
  document: AnimationDocument,
  curves: Record<string, unknown>
): AnimationDocument {
  const animations: AnimationDocument['animations'] = {}
  for (const [id, names] of Object.entries(curves)) {
    const clip = document.animations[id]
    if (!clip || !names || typeof names !== 'object') continue
    const bones = Object.fromEntries(
      Object.keys(names)
        .filter(name => Object.hasOwn(clip.bones, name))
        .map(name => [name, clip.bones[name]!])
    )
    animations[id] = { bones }
  }
  return { formatVersion: '1.8.0', animations, extras: {} }
}

export function serializeAnimationEditorData(
  document: AnimationDocument | null | undefined
): string | null {
  const data = animationEditorDataValue(document)
  return data ? `${JSON.stringify(data, null, 2)}\n` : null
}

/** External game-file edits invalidate saved handles instead of overwriting them. */
export async function restoreAnimationEditorData(
  document: AnimationDocument,
  source: string
): Promise<AnimationDocument> {
  return restoreAnimationEditorValue(document, JSON.parse(source))
}

/** Restore curve handles from an already-parsed JSON value (for example from a shared tape). */
export async function restoreAnimationEditorValue(
  document: AnimationDocument,
  data: unknown
): Promise<AnimationDocument> {
  if (!data || typeof data !== 'object') throw new Error('Invalid animation curve data.')
  const { version, bakedSource, authoredSource, curves } = data as Record<string, unknown>
  if (
    (version !== 1 && version !== 2) ||
    !curves ||
    typeof curves !== 'object' ||
    Array.isArray(curves)
  ) {
    throw new Error('Unsupported animation curve data.')
  }
  let authored: AnimationDocument
  if (version === 1) {
    if (typeof bakedSource !== 'string' || typeof authoredSource !== 'string')
      throw new Error('Unsupported animation curve data.')
    if (!sameSource(serializeAnimationDocument(document), bakedSource)) return document
    authored = await parseAnimationDocument(authoredSource)
  } else {
    authored = parseAnimationValue({ animations: (data as Record<string, unknown>).authored })
  }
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
  if (version === 2) {
    const native = curveBones(document, curves as Record<string, unknown>)
    if (!sameSource(serializeAnimationDocument(native), serializeAnimationDocument(authored)))
      return document
    const animations = { ...document.animations }
    for (const [id, clip] of Object.entries(authored.animations)) {
      const previous = animations[id]!
      animations[id] = { ...previous, bones: { ...previous.bones, ...clip.bones } }
    }
    return { ...document, animations, editorDataPresent: true }
  }
  if (!sameSource(serializeAnimationDocument(authored), bakedSource as string))
    throw new Error('Animation curve data does not match its baked source.')
  authored.editorDataPresent = true
  return authored
}
