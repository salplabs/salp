import { scopedExtensionKey } from './lifetime'
import type { ExtensionStorage, UiExtensionHostOptions } from './contracts'

export function extensionStorage(
  id: string,
  storage: UiExtensionHostOptions['storage'],
  active: () => boolean
): ExtensionStorage {
  const key = (name: string) => {
    if (!name || /[\u0000-\u001f]/.test(name))
      throw new Error('Storage keys must be nonempty printable strings')
    return `salp.ui-extension.${scopedExtensionKey(id, name)}`
  }
  return {
    read<T>(name: string, fallback: T): T {
      try {
        const raw = storage?.getItem(key(name))
        return raw ? (JSON.parse(raw) as T) : fallback
      } catch {
        return fallback
      }
    },
    write(name, value) {
      if (!active() || !storage) return false
      try {
        const encoded = JSON.stringify(value)
        if (encoded === undefined) return false
        storage.setItem(key(name), encoded)
        return true
      } catch {
        return false
      }
    },
    remove(name) {
      if (!active() || !storage) return false
      try {
        storage.removeItem(key(name))
        return true
      } catch {
        return false
      }
    }
  }
}
