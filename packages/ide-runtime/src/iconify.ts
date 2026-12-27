/** Convert Bridge / Iconify collection names to Salp `i-collection-name` icon ids. */

export function toIconName(name: string | null | undefined, fallback = 'i-lucide-file'): string {
  const raw = (name ?? '').trim()
  if (!raw) {
    return fallback
  }
  if (raw.startsWith('i-')) {
    return raw
  }
  // Bridge stores `mdi-cube-outline`; the icon id is `i-mdi-cube-outline`.
  if (raw.startsWith('mdi-') || raw.startsWith('lucide-') || raw.startsWith('simple-icons-')) {
    return `i-${raw}`
  }
  // Bare Iconify `collection:name` → `i-collection-name`
  if (raw.includes(':')) {
    const [collection, ...rest] = raw.split(':')
    const icon = rest.join(':')
    if (collection && icon) {
      return `i-${collection}-${icon}`
    }
  }
  return fallback
}
