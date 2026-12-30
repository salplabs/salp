import { createMemo } from '@solidjs/signals'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import {
  particleComponentPointer,
  particleEmitterShapeOutline,
  type ParticleHandleKey,
  type ParticleStageGuides
} from '@salpland/editor-particle'
import { Molang } from '@salpland/molang'
import type { ParticleExpression } from '@salpland/particle-renderer/core'
import type { ParticleOpenSections } from '../particleViews'
import type { ParticlePreviewSettings } from '../types'
import type { ParticleDocument } from './particleDocument'

const ACCELERATION = particleComponentPointer('particle_motion_dynamic', 'linear_acceleration')
const KILL_PLANE = particleComponentPointer('particle_kill_plane')
const COLLISION_RADIUS = particleComponentPointer('particle_motion_collision', 'collision_radius')

const numbers = (value: unknown, length: number): number[] | null =>
  Array.isArray(value) &&
  value.length >= length &&
  value.slice(0, length).every(entry => typeof entry === 'number')
    ? (value.slice(0, length) as number[])
    : null

/**
 * What the open Recipe sections draw on the stage, and what may be dragged
 * there: plain numbers only, never a value written as Molang.
 */
export function createParticleStage(options: {
  document: ParticleDocument
  open: ParticleOpenSections
  settings: ParticlePreviewSettings
  readonly(): boolean
}) {
  const { document, open } = options

  /** Formulas are evaluated with the scenario's values; random or game-driven ones fall back. */
  const outline = createMemo(() => {
    const config = document.config()
    if (!config) return null
    const molang = new Molang({ variable: { ...options.settings.variables } })
    return particleEmitterShapeOutline(config, (expression: ParticleExpression) => {
      if (typeof expression === 'number') return expression
      if (/random|\b(?:query|q)\.|\b(?:temp|t)\./i.test(expression)) return null
      const value = molang.execute(expression)
      return typeof value === 'number' ? value : null
    })
  })

  const pointers = createMemo(() => {
    const shape = document.effect()?.choices.shape
    const inShape = (key: string) =>
      shape ? particleComponentPointer(`emitter_shape_${shape}`, key) : null
    return {
      offset: inShape('offset'),
      radius: inShape('radius'),
      half_dimensions: inShape('half_dimensions'),
      direction: inShape('direction'),
      acceleration: ACCELERATION,
      kill_plane: KILL_PLANE,
      collision_radius: COLLISION_RADIUS
    } satisfies Record<ParticleHandleKey, string | null>
  })

  const guides = createMemo<ParticleStageGuides | null>(
    () => {
      const shape = outline()
      if (!shape) return null
      const at = pointers()
      const acceleration = open.motion ? numbers(document.value(ACCELERATION), 3) : null
      const killPlane = open.end ? numbers(document.value(KILL_PLANE), 4) : null
      const radius = document.value(COLLISION_RADIUS)
      const collisionRadius = open.collision && typeof radius === 'number' ? radius : null
      const editable: ParticleHandleKey[] = []
      if (!options.readonly() && document.editable()) {
        // An absent value is the game's default, which a drag may replace.
        const plain = (pointer: string | null, length: number) => {
          const value = pointer && document.value(pointer)
          return (
            value === undefined ||
            (length === 1 ? typeof value === 'number' : !!numbers(value, length))
          )
        }
        if (open.shape && at.offset) {
          if (shape.kind !== 'entity_aabb' && plain(at.offset, 3)) editable.push('offset')
          if ((shape.kind === 'sphere' || shape.kind === 'disc') && plain(at.radius, 1))
            editable.push('radius')
          if (shape.kind === 'box' && plain(at.half_dimensions, 3)) editable.push('half_dimensions')
          if (numbers(document.value(at.direction!), 3)) editable.push('direction')
        }
        if (acceleration) editable.push('acceleration')
        if (killPlane) editable.push('kill_plane')
        if (collisionRadius !== null) editable.push('collision_radius')
      }
      return {
        outline: shape,
        acceleration: acceleration as ParticleStageGuides['acceleration'],
        killPlane: killPlane as ParticleStageGuides['killPlane'],
        collisionRadius,
        editable
      }
    },
    // Most edits change nothing that is drawn here.
    { equals: jsonEquals }
  )

  /** A handle drag is one gesture, so it undoes in one step. */
  function onHandle(
    phase: 'start' | 'move' | 'end',
    key: ParticleHandleKey,
    value: number | number[] | null
  ) {
    if (phase === 'start') return document.beginGesture()
    if (phase === 'end') return document.endGesture()
    const pointer = pointers()[key]
    if (!pointer || value === null) return
    if (Array.isArray(value)) void document.writeNumbers(pointer, value)
    else void document.write(pointer, value)
  }

  return { guides, onHandle }
}
