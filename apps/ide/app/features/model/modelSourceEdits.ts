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
  type EditableGeometry,
  type GeometryDocument,
  type AnimationDocument
} from '@salpland/editor-model'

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
  if (isJsonObject(a) && isJsonObject(b) && tape.kind(entry) === OBJECT) {
    const removed: number[] = []
    const added: [string, unknown][] = []
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const before = Object.hasOwn(a, key) ? a[key] : undefined
      const after = Object.hasOwn(b, key) ? b[key] : undefined
      if (before === after) continue
      const child = tape.named(entry, key)
      if (child !== NONE && after !== undefined) patch(tape, edits, child, before, after)
      else if (child !== NONE) removed.push(child)
      else if (!jsonEquals(before, after)) added.push([key, after])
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
  } else if (Array.isArray(a) && Array.isArray(b) && tape.kind(entry) === ARRAY) {
    let from = 0,
      end = a.length,
      to = b.length
    while (from < end && from < to && jsonEquals(a[from], b[from])) from++
    while (from < end && from < to && jsonEquals(a[end - 1], b[to - 1])) {
      end--
      to--
    }
    if (from === end && from === to) return
    const items: number[] = []
    for (let at = entry + 1; at < tape.after(entry); at = tape.after(at)) items.push(at)
    if (items.length !== a.length) return edits.replace(entry, b)
    const last = end - 1
    // One item went to the other end of what changed, the rest moved up.
    const isMove = (x: unknown[], y: unknown[]) =>
      end === to &&
      from < last &&
      jsonEquals(x[from], y[last]) &&
      jsonEquals(x.slice(from + 1, end), y.slice(from, last))
    if (isMove(a, b) && edits.move(entry, from, last)) return
    if (isMove(b, a) && edits.move(entry, last, from)) return
    for (; from < end && from < to; from++) patch(tape, edits, items[from]!, a[from], b[from])
    if (from < end) return edits.removeAll(entry, items.slice(from, end))
    const added = b.slice(from, to)
    if (!added.length) return
    if (end < a.length) edits.insertBefore(items[end]!, added)
    else
      edits.appendAll(
        entry,
        added.map(value => [null, value])
      )
  } else if (!jsonEquals(a, b)) edits.replace(entry, b)
}

function initial(tape: Tape, value: unknown): Changes {
  const source = value ? new Edits(tape).print(value, '') + '\n' : ''
  return [{ from: 0, to: tape.text.length, insert: tape.text.create(source) }]
}

/** An empty file gets its first value. A broken one stays as it is. */
function isEmpty(tape: Tape) {
  if (!tape.count && !tape.text.toString().trim()) return true
  if (tape.isBroken) throw new Error('Invalid model source.')
  return false
}

/** Old files keep a geometry's texture size next to its bones. */
function legacyValue(tape: Tape, entry: number, value: Record<string, unknown>) {
  const { description, ...result } = value
  const { identifier, ...fields } = description as Record<string, unknown>
  for (const [key, field] of Object.entries(fields)) {
    const alias = key.replace(/^texture_(width|height)$/, 'texture$1')
    if (tape.named(entry, alias) !== NONE || key.startsWith('texture_')) result[alias] = field
    else Object.assign((result.description ??= {}), { [key]: field })
  }
  return result
}

export function geometryEdits(
  tape: Tape,
  before: GeometryDocument,
  after: GeometryDocument
): Changes {
  const list = tape.count ? tape.named(0, 'minecraft:geometry') : NONE
  if (isEmpty(tape) || (!before.legacy && list === NONE && tape.after(0) === 1))
    return initial(tape, geometryDocumentValue(after))
  const edits = new Edits(tape)
  // A bone both versions share stands for itself, at the same index or
  // after a move, so only changed bones are written out and compared.
  const values = new Map<unknown, unknown>()
  const valueIn = (other: GeometryDocument) => (geometry: EditableGeometry, i: number) => {
    const twin = other.geometries[i]
    const isAligned = twin?.bones.length === geometry.bones.length
    return geometryToValue(geometry, (bone, at) => {
      if (isAligned && twin.bones[at] === bone) return bone
      if (!values.has(bone)) values.set(bone, boneToValue(bone))
      return values.get(bone)
    })
  }
  if (!before.legacy && (list === NONE || tape.kind(list) !== OBJECT)) {
    patch(
      tape,
      edits,
      0,
      geometryDocumentValue(before, valueIn(after)),
      geometryDocumentValue(after, valueIn(before))
    )
    return edits.finish()
  }
  if (before.geometries.length !== after.geometries.length)
    throw new Error('Cannot resize this geometry container.')
  before.geometries.forEach((a, i) => {
    const b = after.geometries[i]!
    if (a === b) return
    const [left, right] = [valueIn(after)(a, i), valueIn(before)(b, i)]
    if (!before.legacy) return patch(tape, edits, list, left, right)
    const [old, name] = [a.description.identifier!, b.description.identifier!]
    const entry = tape.named(0, old)
    if (entry === NONE) throw new Error('Geometry is missing from source.')
    if (old !== name) {
      if (tape.named(0, name) !== NONE) throw new Error('Duplicate geometry identifier.')
      edits.rename(entry, name)
    }
    const legacy = (value: unknown) => legacyValue(tape, entry, value as Record<string, unknown>)
    patch(tape, edits, entry, legacy(left), legacy(right))
  })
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
  if (isEmpty(tape)) return initial(tape, animationDocumentValue(after))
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
  const whole = () => animationEditorDataValue(after)
  if (isEmpty(tape)) return after && whole() ? initial(tape, whole()) : []
  const edits = new Edits(tape)
  if (
    before?.editorDataPresent &&
    after?.editorDataPresent &&
    jsonEquals(tape.value(tape.named(0, 'version')), 2)
  ) {
    const left = animationEditorDataValue(changedAnimations(before, after))!
    const right = animationEditorDataValue(changedAnimations(after, before))!
    const curves = tape.named(0, 'curves')
    for (const id of Object.keys({ ...left.curves, ...right.curves })) {
      const clip = tape.named(curves, id)
      if (clip === NONE || tape.childCount(clip) <= Object.keys(left.curves[id] ?? {}).length)
        continue
      for (const side of [left, right]) {
        side.curves = { [id]: {}, ...side.curves }
        side.authored = { [id]: { bones: {} }, ...(side.authored as object) }
      }
    }
    patch(tape, edits, 0, left, right)
  } else {
    const value = whole()
    if (!value) return initial(tape, null)
    patch(tape, edits, 0, tape.value(0), value)
  }
  return edits.finish()
}
