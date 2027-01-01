import { childPointer } from '@salplabs/json-source'
import type { ServerCoordinateOverlay, ServerCoordinatePreviewData } from '~/features/serverPreview'

type ServerBlockOverlay = ServerCoordinateOverlay & {
  category: ServerBlockOverlayCategory
}

type ServerBlockOverlayCategory = 'collision' | 'selection'

type ServerBlockPreviewData = ServerCoordinatePreviewData & {
  overlays: ServerBlockOverlay[]
}

type JsonRecord = Record<string, unknown>
type ComponentSource = { components: JsonRecord; pointer: string; label: string }
type BlockBox = { origin: [number, number, number]; size: [number, number, number] }

const COLORS: Record<ServerBlockOverlayCategory, number> = {
  collision: 0xf97316,
  selection: 0x22d3ee
}

const LEGEND_LABELS: Record<ServerBlockOverlayCategory, string> = {
  collision: 'Collision box',
  selection: 'Selection box'
}

const DEFAULT_ORIGIN: [number, number, number] = [-8, 0, -8]
const DEFAULT_SIZE: [number, number, number] = [16, 16, 16]
const BLOCK_PIXEL_SCALE = 16

function record(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function vector(value: unknown): [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null
  const result = value.map(finiteNumber)
  return result.every(entry => entry !== null) ? [result[0]!, result[1]!, result[2]!] : null
}

function componentName(name: string): string {
  return name.toLowerCase()
}

function findBlockRoot(value: unknown): { block: JsonRecord; pointer: string } | null {
  const root = record(value)
  if (!root) return null
  const block = record(root['minecraft:block'])
  return block ? { block, pointer: '/minecraft:block' } : { block: root, pointer: '' }
}

function collectComponentSources(value: unknown): ComponentSource[] {
  const blockRoot = findBlockRoot(value)
  if (!blockRoot) return []
  const { block, pointer } = blockRoot
  const sources: ComponentSource[] = []
  const add = (components: unknown, componentsPointer: string, label: string) => {
    const map = record(components)
    if (map) sources.push({ components: map, pointer: componentsPointer, label })
  }

  add(block.components, childPointer(pointer, 'components'), 'Root components')
  if (Array.isArray(block.permutations)) {
    block.permutations.forEach((permutation, index) => {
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

function defaultBox(): BlockBox {
  return {
    origin: [...DEFAULT_ORIGIN] as [number, number, number],
    size: [...DEFAULT_SIZE] as [number, number, number]
  }
}

function validBox(
  origin: [number, number, number],
  size: [number, number, number]
): BlockBox | null {
  if (size.some(value => value < 0)) return null
  return { origin, size }
}

function parseBox(value: unknown): BlockBox[] | null {
  if (value === true) return [defaultBox()]
  if (value === false) return []
  if (Array.isArray(value)) {
    const boxes: BlockBox[] = []
    for (const entry of value) {
      const parsed = parseBox(entry)
      if (parsed === null) continue
      boxes.push(...parsed)
    }
    return boxes
  }
  const component = record(value)
  if (!component) return null
  const origin =
    component.origin === undefined
      ? ([...DEFAULT_ORIGIN] as [number, number, number])
      : vector(component.origin)
  const size =
    component.size === undefined
      ? ([...DEFAULT_SIZE] as [number, number, number])
      : vector(component.size)
  if (!origin || !size) return null
  const box = validBox(origin, size)
  return box ? [box] : null
}

/** Convert block-pixel bounds into the shared Bedrock block-unit overlay space. */
function toOverlayBox(box: BlockBox): {
  position: [number, number, number]
  size: [number, number, number]
} {
  return {
    position: [
      (box.origin[0] + box.size[0] / 2) / BLOCK_PIXEL_SCALE,
      (box.origin[1] + box.size[1] / 2) / BLOCK_PIXEL_SCALE,
      (box.origin[2] + box.size[2] / 2) / BLOCK_PIXEL_SCALE
    ],
    size: box.size.map(value => Math.max(value / BLOCK_PIXEL_SCALE, 0.01)) as [
      number,
      number,
      number
    ]
  }
}

function overlayBase(
  id: string,
  category: ServerBlockOverlayCategory,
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

type DeclarationState = 'missing' | 'disabled' | 'defined' | 'invalid'

/** Extract static block interaction boxes without evaluating permutation conditions. */
export function extractServerBlockOverlays(value: unknown): ServerBlockPreviewData {
  const blockRoot = findBlockRoot(value)
  const sources = collectComponentSources(value)
  const overlays: ServerBlockOverlay[] = []
  const rootStates: Record<ServerBlockOverlayCategory, DeclarationState> = {
    collision: 'missing',
    selection: 'missing'
  }
  let overlayIndex = 0

  for (const source of sources) {
    for (const [rawName, rawValue] of Object.entries(source.components)) {
      const name = componentName(rawName)
      const category =
        name === 'minecraft:collision_box'
          ? 'collision'
          : name === 'minecraft:selection_box'
            ? 'selection'
            : null
      if (!category) continue

      const boxes = parseBox(rawValue)
      if (source.label === 'Root components') {
        rootStates[category] =
          rawValue === false ? 'disabled' : boxes === null ? 'invalid' : 'defined'
      }
      if (boxes === null) continue
      const componentPointer = childPointer(source.pointer, rawName)
      boxes.forEach((box, index) => {
        const converted = toOverlayBox(box)
        const itemPointer = Array.isArray(rawValue)
          ? childPointer(componentPointer, index)
          : componentPointer
        overlays.push({
          ...overlayBase(
            `${category}-${overlayIndex++}`,
            category,
            sourceLabel(
              source,
              `${category === 'collision' ? 'Collision' : 'Selection'} box${boxes.length > 1 ? ` ${index + 1}` : ''}`
            ),
            itemPointer
          ),
          kind: 'box',
          position: converted.position,
          size: converted.size
        })
      })
    }
  }

  for (const category of ['collision', 'selection'] as ServerBlockOverlayCategory[]) {
    if (rootStates[category] !== 'missing') continue
    const defaultPointer = blockRoot
      ? childPointer(childPointer(blockRoot.pointer, 'components'), `minecraft:${category}_box`)
      : `/minecraft:block/components/minecraft:${category}_box`
    const converted = toOverlayBox(defaultBox())
    overlays.unshift({
      ...overlayBase(`default-${category}`, category, `Default ${category} box`, defaultPointer),
      kind: 'box',
      position: converted.position,
      size: converted.size
    })
  }

  const categories = [...new Set(overlays.map(overlay => overlay.category))]
  const legend = (Object.keys(LEGEND_LABELS) as ServerBlockOverlayCategory[])
    .filter(category => categories.includes(category))
    .map(category => ({ category, label: LEGEND_LABELS[category], color: COLORS[category] }))
  return { overlays, legend }
}
