import {
  promoteBoneField,
  promoteGeometryBones,
  type EditableBone,
  type EditableCube,
  type EditableGeometry,
  type EditableLocator
} from './geometryEditor'

/** Self-contained copy of outliner elements. */
export type ModelClipboardPayload = {
  /** Copied bones with their whole subtrees, in authored order. */
  bones: EditableBone[]
  cubes: EditableCube[]
  locators: Array<[string, EditableLocator]>
}

export type ModelElementRef =
  | { kind: 'bone'; bone: string }
  | { kind: 'cube'; bone: string; index: number }
  | { kind: 'locator'; bone: string; name: string }

type PastedModelElements = {
  bones: string[]
  cubes: Array<{ bone: string; index: number }>
  locators: Array<{ bone: string; name: string }>
}

/**
 * Deep copy of editable geometry data. JSON round-tripping (rather than
 * `structuredClone`) also works on reactive proxies handed in by UI state.
 */
export function cloneModelElement<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

const clone = cloneModelElement

/**
 * Copy elements into a clipboard payload. Bones carry their descendants;
 * cubes and locators already inside a copied bone are not duplicated.
 */
export function copyModelElements(
  geometry: EditableGeometry,
  refs: readonly ModelElementRef[]
): ModelClipboardPayload | null {
  const byName = new Map(geometry.bones.map(bone => [bone.name, bone]))
  const copiedBones = new Set<string>()
  for (const ref of refs) {
    if (ref.kind !== 'bone' || !byName.has(ref.bone)) continue
    const pending = [ref.bone]
    while (pending.length > 0) {
      const name = pending.pop()!
      if (copiedBones.has(name)) continue
      copiedBones.add(name)
      for (const bone of geometry.bones) if (bone.parent === name) pending.push(bone.name)
    }
  }
  const cubes: EditableCube[] = []
  const locators: Array<[string, EditableLocator]> = []
  for (const ref of refs) {
    if (ref.kind === 'bone' || copiedBones.has(ref.bone)) continue
    const bone = byName.get(ref.bone)
    if (ref.kind === 'cube') {
      const cube = bone?.cubes[ref.index]
      if (cube) cubes.push(clone(cube))
    } else {
      if (!bone?.locators || !Object.hasOwn(bone.locators, ref.name)) continue
      const locator = bone.locators[ref.name]
      if (locator) locators.push([ref.name, clone(locator)])
    }
  }
  const bones = geometry.bones.filter(bone => copiedBones.has(bone.name)).map(clone)
  if (bones.length === 0 && cubes.length === 0 && locators.length === 0) return null
  return { bones, cubes, locators }
}

/**
 * Next free name for `base`. A trailing number is incremented (`leg0` →
 * `leg1`), otherwise a number is appended (`head` → `head2`).
 */
export function uniqueElementName(base: string, taken: (name: string) => boolean): string {
  if (!taken(base)) return base
  const match = /^(.*?)(\d+)$/.exec(base)
  const stem = match ? match[1]! : base
  let counter = match ? BigInt(match[2]!) + 1n : 2n
  while (taken(`${stem}${counter}`)) counter++
  return `${stem}${counter}`
}

/**
 * Insert a clipboard payload. Pasted root bones become children of `target`
 * when given, otherwise they keep a parent that still exists. Cubes and
 * locators go into `target`, falling back to the first pasted bone.
 */
export function pasteModelElements(
  geometry: EditableGeometry,
  payload: ModelClipboardPayload,
  target: string | null
): PastedModelElements {
  const result: PastedModelElements = { bones: [], cubes: [], locators: [] }
  const existing = new Set(geometry.bones.map(bone => bone.name))
  const targetBone = target ? (geometry.bones.find(bone => bone.name === target) ?? null) : null
  const renamed = new Map<string, string>()
  const copiedNames = new Set(payload.bones.map(bone => bone.name))
  // Locator names are looked up per geometry, so copies get fresh names too.
  const locatorNames = new Set(geometry.bones.flatMap(bone => Object.keys(bone.locators ?? {})))
  const uniqueLocator = (name: string) => {
    const next = uniqueElementName(name, candidate => locatorNames.has(candidate))
    locatorNames.add(next)
    return next
  }
  if (payload.bones.length > 0) promoteGeometryBones(geometry)
  for (const source of payload.bones) {
    const bone = clone(source)
    const name = uniqueElementName(source.name, candidate => existing.has(candidate))
    existing.add(name)
    renamed.set(source.name, name)
    promoteBoneField(bone, 'name')
    promoteBoneField(bone, 'parent')
    bone.name = name
    if (bone.locators && Object.keys(bone.locators).length > 0) {
      promoteBoneField(bone, 'locators')
      bone.locators = Object.fromEntries(
        Object.entries(bone.locators).map(([key, value]) => [uniqueLocator(key), value])
      )
    }
    result.bones.push(name)
    geometry.bones.push(bone)
  }
  for (const [index, source] of payload.bones.entries()) {
    const bone = geometry.bones[geometry.bones.length - payload.bones.length + index]!
    if (source.parent && copiedNames.has(source.parent)) {
      bone.parent = renamed.get(source.parent)
    } else if (targetBone) {
      bone.parent = targetBone.name
    } else if (!source.parent || !existing.has(source.parent)) {
      delete bone.parent
    }
  }

  const host =
    targetBone ??
    (result.bones[0] ? (geometry.bones.find(bone => bone.name === result.bones[0]) ?? null) : null)
  if (!host) return result
  if (payload.cubes.length > 0) {
    promoteBoneField(host, 'cubes')
    for (const cube of payload.cubes) {
      host.cubes.push(clone(cube))
      result.cubes.push({ bone: host.name, index: host.cubes.length - 1 })
    }
  }
  if (payload.locators.length > 0) {
    promoteBoneField(host, 'locators')
    const locators = Object.entries(host.locators ?? {})
    for (const [sourceName, locator] of payload.locators) {
      const name = uniqueLocator(sourceName)
      locators.push([name, clone(locator)])
      result.locators.push({ bone: host.name, name })
    }
    host.locators = Object.fromEntries(locators)
  }
  return result
}
