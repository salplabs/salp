import type { Component } from 'solid-js'
import type { NativeEditorModel } from './nativePane'
import type { NativeEditorAdapter } from '../runtime/editor/nativeAdapterRegistry'

export type NativeEditorRenderer = Component<{ model: NativeEditorModel }> & {
  /** Fetches its code before it shows. */
  preload?: () => Promise<unknown>
}
export type NativeEditorContribution = {
  adapters?: Readonly<Record<string, NativeEditorAdapter>>
  renderers?: Readonly<Record<string, NativeEditorRenderer>>
}
export function nativeRenderer<Model extends NativeEditorModel>(
  renderer: Component<{ model: Model }>
): NativeEditorRenderer {
  return renderer as NativeEditorRenderer
}

type Entry<T> = { value: T; leases: Set<symbol> }
/** Application registrations are leases, independent of project and pane lifetimes. */
export function createNativeEditorRegistrations() {
  const adapters = new Map<string, Entry<NativeEditorAdapter>>()
  const renderers = new Map<string, Entry<NativeEditorRenderer>>()
  const listeners = new Set<() => void>()
  let active = true
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  const check = <T>(
    entries: Map<string, Entry<T>>,
    incoming: Readonly<Record<string, T>>,
    kind: string
  ) => {
    for (const [id, value] of Object.entries(incoming)) {
      if (!id || typeof value !== 'function') throw new Error(`Invalid native ${kind}: ${id}`)
      if (entries.has(id) && entries.get(id)!.value !== value)
        throw new Error(`Native ${kind} already owned: ${id}`)
    }
  }
  function retain<T>(entries: Map<string, Entry<T>>, id: string, value: T) {
    if (!active) throw new Error('Native editor registrations are disposed.')
    const token = Symbol(id)
    const previous = entries.get(id)
    const entry = previous?.value === value ? previous : { value, leases: new Set<symbol>() }
    entry.leases.add(token)
    entries.set(id, entry)
    return {
      changed: entry !== previous,
      remove() {
        if (!entry.leases.delete(token) || entries.get(id) !== entry || entry.leases.size)
          return false
        entries.delete(id)
        return true
      }
    }
  }
  const register = <T>(entries: Map<string, Entry<T>>, id: string, value: T) => {
    if (!id || typeof value !== 'function') throw new Error(`Invalid native registration: ${id}`)
    const lease = retain(entries, id, value)
    if (lease.changed) notify()
    return () => {
      if (lease.remove()) notify()
    }
  }
  function validate(contribution: NativeEditorContribution) {
    if (!active) throw new Error('Native editor registrations are disposed.')
    check(adapters, contribution.adapters ?? {}, 'adapter')
    check(renderers, contribution.renderers ?? {}, 'renderer')
  }
  return {
    adapter: (kind: string) => adapters.get(kind)?.value,
    renderer: (id: string) => renderers.get(id)?.value,
    adapters: () => [...adapters.values()].map(entry => entry.value),
    hasAdapter: (kind: string) => adapters.has(kind),
    subscribe(listener: () => void) {
      if (!active) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    // Explicit replacement is useful for presentation refreshes. Retired cleanup
    // cannot remove a newer lease, even when it uses the same key.
    registerAdapter: (kind: string, adapter: NativeEditorAdapter) =>
      register(adapters, kind, adapter),
    validate,
    install(contribution: NativeEditorContribution, beforePublish?: () => void) {
      // Materialize both namespaces before mutating either one. Declaration
      // getters and validation failures cannot leave a partially visible feature.
      const incoming = {
        adapters: { ...contribution.adapters },
        renderers: { ...contribution.renderers }
      }
      validate(incoming)
      const leases = [
        ...Object.entries(incoming.adapters).map(([id, value]) => retain(adapters, id, value)),
        ...Object.entries(incoming.renderers).map(([id, value]) => retain(renderers, id, value))
      ]
      const release = () => {
        let changed = false
        for (const lease of leases) changed = lease.remove() || changed
        return changed
      }
      try {
        beforePublish?.()
        if (leases.some(lease => lease.changed)) notify()
      } catch (cause) {
        release()
        throw cause
      }
      return () => {
        if (release()) notify()
      }
    },
    dispose() {
      if (!active) return
      active = false
      const changed = adapters.size || renderers.size
      adapters.clear()
      renderers.clear()
      try {
        if (changed) notify()
      } finally {
        listeners.clear()
      }
    }
  }
}
export type NativeEditorRegistrations = ReturnType<typeof createNativeEditorRegistrations>
