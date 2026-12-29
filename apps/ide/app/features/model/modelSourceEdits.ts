import { Strings } from '@salpland/columns'
import { isJsonObject } from '@salpland/json-source'
import { ARRAY, OBJECT, NONE, Edits, Tape } from '@salpland/json-source/tape'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import type { Changes, EditorDocument } from '@salpland/pegea/document'
import {
  animationDocumentValue,
  animationEditorDataValue,
  boneToValue,
  geometryDocumentValue,
  geometryToValue,
  type GeometryDocument,
  type AnimationDocument
} from '@salpland/editor-model'
import type { FieldChange } from './runtime/geometryDraft'

/** One index per open text. The weak key and the document's own listener
 * have the same lifetime, including when a code pane also owns the file. */
const indexes = new WeakMap<EditorDocument, Tape>()
export function modelTape(document: EditorDocument) {
  let tape = indexes.get(document)
  if (!tape) {
    const index = new Tape(document.text, new Strings())
    document.subscribe(({ after, changes }) => index.update(after, changes))
    indexes.set(document, index)
    tape = index
  }
  return tape
}

/** Walk only a projected, changed branch. Compare model values with each
 * other, never with normalized source (defaults can be absent on disk). */
function patch(tape: Tape, edits: Edits, entry: number, a: unknown, b: unknown) {
  if (a === b) return
  if (entry === NONE) throw new Error('Model source changed during editing.')
  if (isJsonObject(a) && isJsonObject(b) && tape.kind(entry) === OBJECT) {
    const removed: number[] = []
    const added: [string, unknown][] = []
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const before = Object.hasOwn(a, key) ? a[key] : undefined
      const after = Object.hasOwn(b, key) ? b[key] : undefined
      if (before === after) continue
      const child = tape.named(entry, key)
      if (after === undefined) {
        if (child !== NONE) removed.push(child)
      } else if (child === NONE) {
        if (!jsonEquals(before, after)) added.push([key, after])
      } else patch(tape, edits, child, before, after)
    }
    // Reuse a vacated slot when a key is renamed or moved. Appending
    // after a removed last child could otherwise strand a comma.
    while (removed.length && added.length) {
      const old = removed.pop()!
      const [key, value] = added.pop()!
      edits.rename(old, key)
      patch(tape, edits, old, tape.value(old), value)
    }
    if (added.length) edits.appendAll(entry, added)
    if (removed.length)
      edits.removeAll(
        entry,
        removed.sort((x, y) => x - y)
      )
    return
  }
  if (
    Array.isArray(a) &&
    Array.isArray(b) &&
    tape.kind(entry) === ARRAY &&
    tape.childCount(entry) === a.length
  ) {
    let at = entry + 1
    let i = 0
    while (i < a.length && i < b.length && jsonEquals(a[i], b[i])) {
      at = tape.after(at)
      i++
    }
    if (
      i < a.length &&
      b.length > a.length &&
      a.slice(i).every((v, k) => jsonEquals(v, b[i + k + b.length - a.length]))
    ) {
      edits.insertBefore(at, b.slice(i, i + b.length - a.length))
      return
    }
    if (
      a.length > b.length &&
      b.slice(i).every((v, k) => jsonEquals(v, a[i + k + a.length - b.length]))
    ) {
      const removed = []
      for (let n = b.length; n < a.length; n++) {
        removed.push(at)
        at = tape.after(at)
      }
      edits.removeAll(entry, removed)
      return
    }
    for (; i < Math.min(a.length, b.length); i++) {
      patch(tape, edits, at, a[i], b[i])
      at = tape.after(at)
    }
    const tail = []
    for (; i < a.length; i++) {
      tail.push(at)
      at = tape.after(at)
    }
    if (tail.length) edits.removeAll(entry, tail)
    for (; i < b.length; i++) edits.append(entry, null, b[i])
    return
  }
  if (!jsonEquals(a, b)) edits.replace(entry, b)
}

function initial(tape: Tape, value: unknown): Changes {
  const edits = new Edits(tape)
  return [
    { from: 0, to: tape.text.length, insert: tape.text.create(edits.print(value, '') + '\n') }
  ]
}
/** Keep comments and number spelling with a bone moved by the outliner. */
function moveBone(edits: Edits, parent: number, a: readonly unknown[], b: readonly unknown[]) {
  if (a.length !== b.length || a === b) return false
  let first = 0,
    last = a.length - 1
  while (first < last && a[first] === b[first]) first++
  while (last > first && a[last] === b[last]) last--
  if (first === last) return false
  const forward = a[first] === b[last]
  if (!forward && b[first] !== a[last]) return false
  for (let i = first; i < last; i++) {
    if (forward ? a[i + 1] !== b[i] : a[i] !== b[i + 1]) return false
  }
  return forward ? edits.move(parent, first, last) : edits.move(parent, last, first)
}

export function geometryEdits(
  tape: Tape,
  before: GeometryDocument,
  after: GeometryDocument,
  fields: FieldChange[]
): Changes {
  const edits = new Edits(tape)
  const root = tape.named(0, 'minecraft:geometry')
  if (
    (!tape.count && !tape.text.toString().trim()) ||
    (!tape.isBroken && !before.legacy && root === NONE && tape.after(0) === 1)
  )
    return initial(tape, geometryDocumentValue(after))
  if (tape.isBroken) throw new Error('Invalid geometry source.')
  const single = root !== NONE && tape.kind(root) === OBJECT
  const targets = new Map<number, Set<number> | null>()
  for (const { path } of fields) {
    const [group, index, kind, bone] = path
    if (
      group !== 'geometries' ||
      index === undefined ||
      before.geometries.length !== after.geometries.length
    ) {
      if (before.legacy || single) throw new Error('Cannot resize this geometry container.')
      patch(tape, edits, 0, geometryDocumentValue(before), geometryDocumentValue(after))
      return edits.finish()
    }
    const i = Number(index)
    if (
      kind !== 'bones' ||
      bone === undefined ||
      path.length === 4 ||
      before.geometries[i]?.bones.length !== after.geometries[i]?.bones.length
    )
      targets.set(i, null)
    else if (targets.get(i) !== null) {
      const set = targets.get(i) ?? new Set()
      set.add(Number(bone))
      targets.set(i, set)
    }
  }
  for (const [i, bones] of targets) {
    const a = before.geometries[i]!,
      b = after.geometries[i]!
    const entry = before.legacy
      ? tape.named(0, a.description.identifier!)
      : single
        ? root
        : tape.find('/minecraft:geometry/' + i)
    if (entry === NONE) throw new Error('Geometry is missing from source.')
    if (
      bones &&
      a.rawBones === undefined &&
      b.rawBones === undefined &&
      a.rawValue === undefined &&
      b.rawValue === undefined
    ) {
      const parent = tape.named(entry, 'bones')
      if (parent === NONE) throw new Error('Missing bones.')
      let at = parent + 1,
        index = 0
      for (const j of [...bones].sort((x, y) => x - y)) {
        while (index < j && at < tape.after(parent)) {
          at = tape.after(at)
          index++
        }
        if (at >= tape.after(parent)) throw new Error('Missing bone.')
        patch(tape, edits, at, boneToValue(a.bones[j]!), boneToValue(b.bones[j]!))
      }
    } else {
      const parent = tape.named(entry, 'bones')
      const skipBones =
        (a.bones === b.bones && a.rawBones === b.rawBones && a.rawValue === b.rawValue) ||
        (parent !== NONE &&
          a.rawBones === undefined &&
          b.rawBones === undefined &&
          moveBone(edits, parent, a.bones, b.bones))
      const valueOf = (g: typeof a) => geometryToValue(skipBones ? { ...g, bones: [] } : g)
      if (!before.legacy) {
        patch(tape, edits, entry, valueOf(a), valueOf(b))
        continue
      }
      const legacy = (g: typeof a) => {
        const value = valueOf(g) as Record<string, unknown>
        const { identifier, ...description } = value.description as Record<string, unknown>
        delete value.description
        for (const [key, v] of Object.entries(description)) {
          const alias =
            key === 'texture_width'
              ? 'texturewidth'
              : key === 'texture_height'
                ? 'textureheight'
                : key
          if (tape.named(entry, alias) !== NONE || key.startsWith('texture_')) value[alias] = v
          else Object.assign((value.description ??= {}), { [key]: v })
        }
        return value
      }
      if (a.description.identifier !== b.description.identifier) {
        const name = b.description.identifier!
        if (tape.named(0, name) !== NONE) throw new Error('Duplicate geometry identifier.')
        edits.rename(entry, name)
      }
      patch(tape, edits, entry, legacy(a), legacy(b))
    }
  }
  return edits.finish()
}

function changedAnimations(a: AnimationDocument, b: AnimationDocument) {
  const animations: AnimationDocument['animations'] = {}
  for (const [id, clip] of Object.entries(a.animations)) {
    const other = b.animations[id]
    if (clip === other) continue
    if (
      !other ||
      clip.rawBones !== other.rawBones ||
      clip.bonesPresent !== other.bonesPresent ||
      a.rawAnimationValues?.[id] !== b.rawAnimationValues?.[id]
    ) {
      animations[id] = clip
      continue
    }
    const bones: typeof clip.bones = {}
    for (const name in clip.bones)
      if (clip.bones[name] !== other.bones[name]) bones[name] = clip.bones[name]!
    animations[id] = { ...clip, bones }
  }
  return { ...a, animations }
}

export function animationEdits(
  tape: Tape,
  before: AnimationDocument,
  after: AnimationDocument
): Changes {
  if (!tape.count && !tape.text.toString().trim())
    return initial(tape, animationDocumentValue(after))
  if (tape.isBroken) throw new Error('Invalid animation source.')
  const edits = new Edits(tape)
  patch(
    tape,
    edits,
    0,
    animationDocumentValue(changedAnimations(before, after)),
    animationDocumentValue(changedAnimations(after, before))
  )
  return edits.finish()
}

/** Version 2 mirrors just the authored bones with handles. A partial clip
 * must keep its parent when another curved bone still lives there. */
export function curveEdits(
  tape: Tape,
  before: AnimationDocument | null,
  after: AnimationDocument | null
): Changes {
  if (!tape.count) {
    if (tape.text.length && tape.text.toString().trim())
      throw new Error('Invalid animation curve source.')
    const value = animationEditorDataValue(after)
    return value ? initial(tape, value) : []
  }
  if (tape.isBroken) throw new Error('Invalid animation curve source.')
  const edits = new Edits(tape)
  const version = tape.named(0, 'version')
  if (
    before &&
    after &&
    before.editorDataPresent &&
    after.editorDataPresent &&
    version !== NONE &&
    tape.value(version) === 2
  ) {
    const left = animationEditorDataValue(changedAnimations(before, after))!
    const right = animationEditorDataValue(changedAnimations(after, before))!
    const curves = tape.named(0, 'curves')
    for (const id of new Set([...Object.keys(left.curves), ...Object.keys(right.curves)])) {
      const clip = tape.named(curves, id)
      if (clip === NONE || tape.childCount(clip) <= Object.keys(left.curves[id] ?? {}).length)
        continue
      for (const side of [left, right]) {
        if (Object.hasOwn(side.curves, id)) continue
        side.curves[id] = {}
        ;(side.authored as Record<string, unknown>)[id] = { bones: {} }
      }
    }
    patch(tape, edits, 0, left, right)
  } else {
    const value = animationEditorDataValue(after)
    if (!value) return [{ from: 0, to: tape.text.length, insert: tape.text.create('') }]
    patch(tape, edits, 0, tape.value(0), value)
  }
  return edits.finish()
}
