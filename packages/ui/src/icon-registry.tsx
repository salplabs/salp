import { createContext, useContext, type ParentProps } from 'solid-js'
import { builtinIcon, normalizeIconName, type IconData } from './icons'

export type { IconData } from './icons'
export { registerBundledIcon } from './icons'
/** Only register trusted application/extension SVG assets, never user-provided markup. */
export type IconCollection = {
  prefix: string
  width?: number
  height?: number
  icons: Readonly<Record<string, IconData | string>>
}
export type IconRegistry = {
  resolve(name: string): Readonly<IconData> | undefined
  /** Resolve a name from the host's local assets; concurrent requests share work. */
  load?(name: string): Promise<Readonly<IconData> | undefined>
  /** Register a local collection. Disposal restores any icons it temporarily replaced. */
  register(collection: IconCollection): () => void
  subscribe(listener: () => void): () => void
}

export type IconRegistryOptions = {
  /** Trusted local assets supplied by the host; the UI never chooses a remote provider. */
  load?(name: string): Promise<IconData | undefined>
}

/** The host owns this plain registry; each rendered tree subscribes within its own lifetime. */
export function createIconRegistry(
  collections: readonly IconCollection[] = [],
  options: IconRegistryOptions = {}
): IconRegistry {
  const icons = new Map<string, Array<{ owner: object; icon: Readonly<IconData> }>>()
  const loaded = new Map<string, Readonly<IconData>>()
  const pending = new Map<string, Promise<Readonly<IconData> | undefined>>()
  const listeners = new Set<() => void>()
  const changed = () => {
    for (const listener of [...listeners]) listener()
  }
  const registry: IconRegistry = {
    resolve: name =>
      icons.get(normalizeIconName(name))?.at(-1)?.icon ??
      builtinIcon(name) ??
      loaded.get(normalizeIconName(name)),
    register(collection) {
      const prefix = collection.prefix.trim().toLowerCase()
      if (!/^[a-z][a-z0-9-]*$/.test(prefix))
        throw new Error(
          'Icon collection prefix must contain lowercase letters, digits, or hyphens.'
        )
      // Validate the whole collection before publishing any replacement.
      const entries = Object.entries(collection.icons).map(([key, raw]) => {
        if (!/^[a-z0-9][a-z0-9-]*$/.test(key)) throw new Error(`Invalid icon name: ${key}`)
        const data = typeof raw === 'string' ? { body: raw } : raw
        const icon = Object.freeze({
          ...data,
          width: data.width ?? collection.width ?? 24,
          height: data.height ?? collection.height ?? 24
        })
        return { name: normalizeIconName(`${prefix}:${key}`), icon }
      })
      const owner = {}
      const registered: string[] = []
      for (const { name, icon } of entries) {
        icons.set(name, [...(icons.get(name) ?? []), { owner, icon }])
        registered.push(name)
      }
      changed()
      let removed = false
      return () => {
        if (removed) return
        removed = true
        for (const name of registered) {
          const remaining = icons.get(name)?.filter(item => item.owner !== owner) ?? []
          if (remaining.length) icons.set(name, remaining)
          else icons.delete(name)
        }
        changed()
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
  if (options.load)
    registry.load = name => {
      const key = normalizeIconName(name)
      const existing = registry.resolve(key)
      if (existing) return Promise.resolve(existing)
      const inFlight = pending.get(key)
      if (inFlight) return inFlight
      const request = Promise.resolve()
        .then(() => options.load!(key))
        .then(icon => {
          if (icon) {
            const data = Object.freeze({ ...icon })
            loaded.set(key, data)
            changed()
            return data
          }
          return undefined
        })
        .finally(() => {
          if (pending.get(key) === request) pending.delete(key)
        })
      pending.set(key, request)
      return request
    }
  for (const collection of collections) registry.register(collection)
  return registry
}
const IconContext = createContext<IconRegistry | null>(null)
export function IconProvider(props: ParentProps<{ registry: IconRegistry }>) {
  return <IconContext value={props.registry}>{props.children}</IconContext>
}
export function useIconRegistry(): IconRegistry | null {
  return useContext(IconContext)
}
