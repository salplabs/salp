import { childPointer } from '@salplabs/json-source'
import type { ServerCoordinateOverlay } from '~/features/serverPreview'

type ServerEntityOverlay = ServerCoordinateOverlay & {
  category: ServerEntityOverlayCategory
  label: string
  sourcePointer: string
}

type ServerEntityOverlayCategory =
  | 'collision'
  | 'hit-test'
  | 'seat'
  | 'projectile'
  | 'trail'
  | 'anchor'
  | 'interaction'

export type ServerEntityOverlayLegend = {
  category: ServerEntityOverlayCategory
  label: string
  color: number
}

type ServerEntityPreviewData = {
  overlays: ServerEntityOverlay[]
  legend: ServerEntityOverlayLegend[]
}

type JsonRecord = Record<string, unknown>
type ComponentSource = { components: JsonRecord; pointer: string; label: string }

const COLORS: Record<ServerEntityOverlayCategory, number> = {
  collision: 0xf97316,
  'hit-test': 0xef4444,
  seat: 0x22c55e,
  projectile: 0x38bdf8,
  trail: 0xa78bfa,
  anchor: 0xfacc15,
  interaction: 0xfb7185
}

const LEGEND_LABELS: Record<ServerEntityOverlayCategory, string> = {
  collision: 'Collision box',
  'hit-test': 'Custom hit test',
  seat: 'Rideable seat',
  projectile: 'Projectile spawn',
  trail: 'Trail spawn',
  anchor: 'Entity-relative anchor',
  interaction: 'Interaction offset'
}

function record(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : null
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function vec3(value: unknown): [number, number, number] | null {
  if (!Array.isArray(value) || value.length < 3) return null
  const result = [number(value[0]), number(value[1]), number(value[2])]
  return result.every(entry => entry !== null) ? [result[0]!, result[1]!, result[2]!] : null
}

function componentName(name: string): string {
  return name.toLowerCase()
}

function findEntityRoot(value: unknown): { entity: JsonRecord; pointer: string } | null {
  const root = record(value)
  if (!root) return null
  const entity = record(root['minecraft:entity'])
  return entity ? { entity, pointer: '/minecraft:entity' } : { entity: root, pointer: '' }
}

function collectComponentSources(value: unknown): ComponentSource[] {
  const entityRoot = findEntityRoot(value)
  if (!entityRoot) return []
  const { entity, pointer } = entityRoot
  const sources: ComponentSource[] = []
  const add = (components: unknown, componentsPointer: string, label: string) => {
    const map = record(components)
    if (map) sources.push({ components: map, pointer: componentsPointer, label })
  }

  add(entity.components, childPointer(pointer, 'components'), 'Root components')

  const groups = record(entity.component_groups)
  if (groups) {
    for (const [groupName, groupValue] of Object.entries(groups)) {
      add(
        groupValue,
        childPointer(childPointer(pointer, 'component_groups'), groupName),
        `Component group ${groupName}`
      )
    }
  }

  if (Array.isArray(entity.permutations)) {
    entity.permutations.forEach((permutation, index) => {
      const permutationRecord = record(permutation)
      add(
        permutationRecord?.components,
        childPointer(childPointer(childPointer(pointer, 'permutations'), index), 'components'),
        `Permutation ${index + 1}`
      )
    })
  }
  return sources
}

function overlayBase(
  id: string,
  category: ServerEntityOverlayCategory,
  label: string,
  sourcePointer: string
) {
  return {
    id,
    category,
    label,
    sourcePointer,
    color: COLORS[category],
    opacity: category === 'collision' ? 0.92 : 0.96
  }
}

function sourceLabel(source: ComponentSource, suffix: string): string {
  return `${source.label} · ${suffix}`
}

function declaredCollisionHeight(source: ComponentSource): number | null {
  const collisionEntry = Object.entries(source.components).find(
    ([rawName]) => componentName(rawName) === 'minecraft:collision_box'
  )
  const collisionValue = collisionEntry?.[1]
  if (collisionValue === undefined || collisionValue === false) return null
  if (collisionValue === true) return 1
  const collision = record(collisionValue)
  if (!collision) return null
  return Math.max(0, number(collision.height) ?? 1)
}

function anchorHeight(anchor: number | null, entityHeight: number): number {
  // Bedrock projectile anchors: 0 feet, 1 eye height, 2 middle of the box.
  // A server file has no client eye locator, so the top of its collision box is
  // the stable authoring approximation for eye height.
  if (anchor === 2) return entityHeight / 2
  if (anchor === 1) return entityHeight
  return 0
}

function addPoint(
  overlays: ServerEntityOverlay[],
  id: string,
  category: ServerEntityOverlayCategory,
  label: string,
  sourcePointer: string,
  position: [number, number, number]
) {
  overlays.push({
    ...overlayBase(id, category, label, sourcePointer),
    kind: 'point',
    position,
    radius: category === 'seat' ? 0.14 : 0.12
  })
}

/** Extract static, entity-relative declarations without evaluating runtime AI. */
export function extractServerEntityOverlays(value: unknown): ServerEntityPreviewData {
  const entityRoot = findEntityRoot(value)
  const sources = collectComponentSources(value)
  const overlays: ServerEntityOverlay[] = []
  let rootCollision = false
  const rootSource = sources.find(source => source.label === 'Root components')
  const rootEntityHeight = rootSource ? (declaredCollisionHeight(rootSource) ?? 1) : 1
  let overlayIndex = 0

  for (const source of sources) {
    const entityHeight = declaredCollisionHeight(source) ?? rootEntityHeight
    for (const [rawName, rawValue] of Object.entries(source.components)) {
      const name = componentName(rawName)
      const componentPointer = childPointer(source.pointer, rawName)

      if (name === 'minecraft:collision_box') {
        if (rawValue === false) {
          if (source.label === 'Root components') rootCollision = true
          continue
        }
        if (rawValue === true) {
          if (source.label === 'Root components') rootCollision = true
          overlays.push({
            ...overlayBase(
              `collision-${overlayIndex++}`,
              'collision',
              sourceLabel(source, 'Collision box'),
              componentPointer
            ),
            kind: 'box',
            position: [0, 0.5, 0],
            size: [1, 1, 1]
          })
          continue
        }
        const component = record(rawValue)
        if (!component) continue
        const width = Math.max(0, number(component.width) ?? 1)
        const height = Math.max(0, number(component.height) ?? 1)
        if (source.label === 'Root components') rootCollision = true
        overlays.push({
          ...overlayBase(
            `collision-${overlayIndex++}`,
            'collision',
            sourceLabel(source, 'Collision box'),
            componentPointer
          ),
          kind: 'box',
          position: [0, height / 2, 0],
          size: [Math.max(width, 0.01), Math.max(height, 0.01), Math.max(width, 0.01)]
        })
        continue
      }

      const component = record(rawValue)
      if (!component) continue

      if (name === 'minecraft:custom_hit_test') {
        const entries = Array.isArray(component.hitboxes) ? component.hitboxes : [component]
        entries.forEach((entry, index) => {
          const hitbox = record(entry)
          if (!hitbox) return
          const width = number(hitbox.width)
          const height = number(hitbox.height)
          const pivot = vec3(hitbox.pivot) ?? [0, 0, 0]
          if (width === null || height === null) return
          const hitboxPointer = Array.isArray(component.hitboxes)
            ? `${componentPointer}/hitboxes/${index}`
            : componentPointer
          overlays.push({
            ...overlayBase(
              `hit-test-${overlayIndex++}`,
              'hit-test',
              sourceLabel(source, `Hitbox ${index + 1}`),
              hitboxPointer
            ),
            kind: 'box',
            position: pivot,
            size: [Math.max(width, 0.01), Math.max(height, 0.01), Math.max(width, 0.01)]
          })
        })
        continue
      }

      if (name === 'minecraft:rideable') {
        const seats = Array.isArray(component.seats) ? component.seats : [component.seats]
        seats.forEach((seat, index) => {
          const seatRecord = record(seat)
          const position = vec3(seatRecord?.position)
          if (!position) return
          addPoint(
            overlays,
            `seat-${overlayIndex++}`,
            'seat',
            sourceLabel(source, `Seat ${index + 1}`),
            `${componentPointer}/seats/${Array.isArray(component.seats) ? index : 'position'}`,
            position
          )
        })
        continue
      }

      if (name === 'minecraft:projectile') {
        const offset = vec3(component.offset) ?? [0, 0, 0]
        const anchor = number(component.anchor) ?? 0
        const position: [number, number, number] = [
          offset[0],
          anchorHeight(anchor, entityHeight) + offset[1],
          offset[2]
        ]
        addPoint(
          overlays,
          `projectile-${overlayIndex++}`,
          'projectile',
          sourceLabel(source, 'Projectile spawn'),
          `${componentPointer}/offset`,
          position
        )
        continue
      }

      if (name === 'minecraft:trail') {
        addPoint(
          overlays,
          `trail-${overlayIndex++}`,
          'trail',
          sourceLabel(source, 'Trail spawn'),
          `${componentPointer}/spawn_offset`,
          vec3(component.spawn_offset) ?? [0, 0, 0]
        )
        continue
      }

      if (name === 'minecraft:ground_offset') {
        const offset = component.value === undefined ? 0 : number(component.value)
        if (offset !== null) {
          addPoint(
            overlays,
            `ground-${overlayIndex++}`,
            'anchor',
            sourceLabel(source, 'Ground offset'),
            `${componentPointer}/value`,
            [0, offset, 0]
          )
        }
        continue
      }

      if (name === 'minecraft:interact') {
        const rawInteractions = component.interactions
        const isArray = Array.isArray(rawInteractions)
        const interactions = isArray ? rawInteractions : [rawInteractions]
        interactions.forEach((interaction, index) => {
          const interactionRecord = record(interaction)
          const offset = number(interactionRecord?.drop_item_y_offset)
          if (offset === null || interactionRecord?.drop_item_slot === undefined) return
          const interactionPointer = isArray
            ? `${componentPointer}/interactions/${index}`
            : `${componentPointer}/interactions`
          addPoint(
            overlays,
            `interaction-${overlayIndex++}`,
            'interaction',
            sourceLabel(source, `Interaction ${index + 1} drop offset`),
            `${interactionPointer}/drop_item_y_offset`,
            [0, offset, 0]
          )
        })
        continue
      }

      // This is deliberately limited to the static owner offset. Target and
      // teleport offsets are runtime/AI coordinates and are not entity-local.
      if (name === 'minecraft:behavior.fire_at_target') {
        const offset = vec3(component.owner_offset)
        if (offset) {
          const anchor = number(component.owner_anchor) ?? 0
          addPoint(
            overlays,
            `owner-${overlayIndex++}`,
            'anchor',
            sourceLabel(source, 'Owner anchor'),
            `${componentPointer}/owner_offset`,
            [offset[0], anchorHeight(anchor, entityHeight) + offset[1], offset[2]]
          )
        }
      }
    }
  }

  if (!rootCollision) {
    const defaultCollisionPointer = entityRoot
      ? childPointer(childPointer(entityRoot.pointer, 'components'), 'minecraft:collision_box')
      : '/minecraft:entity/components/minecraft:collision_box'
    overlays.unshift({
      ...overlayBase(
        'collision-default',
        'collision',
        'Default collision box',
        defaultCollisionPointer
      ),
      kind: 'box',
      position: [0, 0.5, 0],
      size: [1, 1, 1]
    })
  }

  const categories = [...new Set(overlays.map(overlay => overlay.category))]
  const legend = (Object.keys(LEGEND_LABELS) as ServerEntityOverlayCategory[])
    .filter(category => categories.includes(category))
    .map(category => ({ category, label: LEGEND_LABELS[category], color: COLORS[category] }))
  return { overlays, legend }
}
