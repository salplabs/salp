import {
  resolveFileIcon as catalogFileIcon,
  resolveDirectoryIcon as catalogDirectoryIcon,
  type FileIconAppearance
} from '@salplabs/ide-runtime/browser/shell'

const accents: Record<string, string> = {
  behaviorPack: 'var(--salp-pack-behavior)',
  resourcePack: 'var(--salp-pack-resource)',
  skinPack: 'var(--salp-pack-skin)',
  worldTemplate: 'var(--salp-pack-world)'
}

/** Catalogs own classification and glyphs; the IDE theme owns pack accents. */
function themed(appearance: FileIconAppearance): FileIconAppearance {
  const color = appearance.packTypeId && accents[appearance.packTypeId]
  return color ? { ...appearance, color } : appearance
}
export function resolveFileIcon(...args: Parameters<typeof catalogFileIcon>): FileIconAppearance {
  return themed(catalogFileIcon(...args))
}
export function resolveDirectoryIcon(
  ...args: Parameters<typeof catalogDirectoryIcon>
): FileIconAppearance {
  return themed(catalogDirectoryIcon(...args))
}
