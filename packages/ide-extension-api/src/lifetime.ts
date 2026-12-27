import type { Dispose } from './contracts'

export function createExtensionLifetime() {
  let active = true
  const cleanups = new Set<Dispose>()
  return {
    get active() {
      return active
    },
    own(dispose: Dispose): Dispose {
      if (!active) {
        dispose()
        return () => {}
      }
      let retained = true
      const release = () => {
        if (!retained) return
        retained = false
        cleanups.delete(release)
        dispose()
      }
      cleanups.add(release)
      return release
    },
    dispose() {
      if (!active) return
      active = false
      const failures: unknown[] = []
      for (const cleanup of [...cleanups].reverse()) {
        try {
          cleanup()
        } catch (cause) {
          failures.push(cause)
        }
      }
      if (failures.length) throw new AggregateError(failures, 'Extension cleanup failed')
    }
  }
}
export type ExtensionLifetime = ReturnType<typeof createExtensionLifetime>

// Percent-encode each component, including the separator left by encodeURIComponent.
export function scopedExtensionKey(extension: string, local: string): string {
  const part = (value: string) => encodeURIComponent(value).replaceAll('.', '%2E')
  return `${part(extension)}.${part(local)}`
}

export function extensionKey(extension: string, local: string): string {
  if (!/^[a-z0-9][a-z0-9_.-]{1,63}$/.test(extension) || !/^[a-z][a-z0-9_.-]*$/i.test(local))
    throw new Error('Extension ids must contain letters, numbers, dots, dashes or underscores')
  return `extension.${scopedExtensionKey(extension, local)}`
}
