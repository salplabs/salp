import type { GeometryDocument } from '@salplabs/editor-model'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'

type Fields = Record<string, unknown>
type Node = { value: Fields; parent?: Node; key: string; view: Fields }
export type FieldChange = { path: string[]; before: unknown; after: unknown }

const views = new WeakMap<object, Node>()

/** The plain data behind a view, for readers that only need its current
 * state. It is cheaper to read, and unlike a view it can go to a worker. */
export function plainGeometry<T extends object>(view: T): T {
  return (views.get(view)?.value ?? view) as T
}

function at(root: unknown, path: string[]) {
  for (const key of path) root = (root as Fields | undefined)?.[key]
  return root
}

/** Commands can hold onto a cube or vector across pointer moves. Give each
 * one a stable view and detach only its ancestors on the first write. */
export function geometryDraft(source: GeometryDocument) {
  const nodes = new WeakMap<object, Node>()
  const dirty = new Set<Node>()
  const paths = new Map<string, string[]>()
  let base = source
  /** A command can still hold an element it took out of its list. */
  const isPlaced = (node: Node) => node.parent!.value[node.key] === node.value
  function detach(node: Node) {
    if (dirty.has(node)) return
    dirty.add(node)
    const old = node.value
    const placed = node.parent && isPlaced(node)
    node.value = Array.isArray(old) ? (old.slice() as unknown as Fields) : { ...old }
    nodes.delete(old)
    nodes.set(node.value, node)
    if (placed) {
      detach(node.parent!)
      node.parent!.value[node.key] = node.value
    }
  }
  function record(node: Node, key: string) {
    const path = [key]
    // Array operations may shift many indices, or shorten the array in a single write.
    if (Array.isArray(node.value) && (key === 'length' || Number(key) >= node.value.length))
      path.pop()
    detach(node)
    for (let p = node; p.parent; p = p.parent) {
      if (!isPlaced(p)) return
      path.unshift(p.key)
    }
    paths.set(path.map(key => key.replaceAll('~', '~0').replaceAll('/', '~1')).join('/'), path)
  }
  function holdsView(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false
    if (views.has(value)) return true
    for (const key of Object.keys(value)) if (holdsView((value as Fields)[key])) return true
    return false
  }
  /** The plain value behind what a command assigns. Elements it took from
   * elsewhere follow to their new place, so views it holds stay valid. */
  function adopt(input: unknown, parent: Node, key: string): unknown {
    if (!holdsView(input)) return input
    const known = views.get(input as object)
    if (known) {
      known.parent = parent
      known.key = key
      return known.value
    }
    // Keep the identity of a newly assigned container: commands often
    // populate it immediately through the result of a nullish assignment.
    const container = input as Fields
    const node = view(container, parent, key)
    dirty.add(node)
    for (const name of Object.keys(container)) {
      const value = adopt(container[name], node, name)
      if (value !== container[name]) container[name] = value
    }
    return container
  }
  function view(value: Fields, parent?: Node, key = ''): Node {
    const known = nodes.get(value)
    if (known) {
      known.parent = parent
      known.key = key
      return known
    }
    const node: Node = { value, parent, key, view: {} }
    node.view = new Proxy(Array.isArray(value) ? ([] as unknown as Fields) : {}, {
      get(_, key: string) {
        const child = node.value[key]
        if (!Object.hasOwn(node.value, key)) return child
        return child && typeof child === 'object' ? view(child as Fields, node, key).view : child
      },
      has: (_, key) => key in node.value,
      ownKeys: () => Reflect.ownKeys(node.value),
      getOwnPropertyDescriptor(_, key) {
        const d = Object.getOwnPropertyDescriptor(node.value, key)
        return (
          d && {
            ...d,
            writable: true,
            configurable: key !== 'length' || !Array.isArray(node.value)
          }
        )
      },
      set(_, key: string, input) {
        const v = adopt(input, node, key)
        if (!Object.hasOwn(node.value, key) || node.value[key] !== v) {
          record(node, key)
          node.value[key] = v
        }
        return true
      },
      deleteProperty(_, key: string) {
        if (Object.hasOwn(node.value, key)) {
          record(node, key)
          delete node.value[key]
        }
        return true
      }
    })
    nodes.set(value, node)
    views.set(node.view, node)
    return node
  }
  const root = view(source as unknown as Fields)
  function changes() {
    const result: FieldChange[] = []
    for (const path of paths.values()) {
      const before = at(base, path),
        after = at(root.value, path)
      if (!jsonEquals(before, after)) result.push({ path, before, after })
    }
    return result
  }
  return {
    view: root.view as unknown as GeometryDocument,
    get base() {
      return base
    },
    changes,
    finish() {
      const edits = changes()
      if (edits.length) base = root.value as unknown as GeometryDocument
      dirty.clear()
      paths.clear()
      return edits
    }
  }
}

/** What a list of changes made of a model, or what it was before them. */
export function replay(
  source: GeometryDocument,
  fields: readonly FieldChange[],
  direction: 'undo' | 'redo'
) {
  const draft = geometryDraft(source)
  for (const { path, before, after } of fields) {
    const value = direction === 'undo' ? before : after
    const owner = at(draft.view, path.slice(0, -1)) as Fields | undefined
    // Without its owner, a field comes back with the change of that one.
    if (!owner || typeof owner !== 'object') continue
    if (value === undefined) delete owner[path.at(-1)!]
    else owner[path.at(-1)!] = value
  }
  draft.finish()
  return draft.base
}
