import { isVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'

const previews = new Map<string, number>()

export function isReadonlyResourcePath(path: string): boolean {
  path = path.replaceAll('\\', '/').replace(/^\.\//, '')
  return isVanillaResourcePath(path) || previews.has(path)
}

export function retainReadonlyResourcePath(path: string): () => void {
  path = path.replaceAll('\\', '/').replace(/^\.\//, '')
  previews.set(path, (previews.get(path) ?? 0) + 1)
  let active = true
  return () => {
    if (!active) return
    active = false
    const count = (previews.get(path) ?? 1) - 1
    if (count) previews.set(path, count)
    else previews.delete(path)
  }
}
