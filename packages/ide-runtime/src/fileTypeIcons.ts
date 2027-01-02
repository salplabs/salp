/**
 * Bridge fileDefinition icons + pack-type colors for explorer / tabs.
 *
 * Classification is supplied by the native Bedrock catalog. This module only
 * maps a classifier id to its catalog icon and applies pack accent colors.
 */

import fileTypeIconsData from './generated/fileTypeIcons.json'
import packTypesData from './generated/packTypes.json'
import { normalizeProjectPath } from './paths'

/** Convert Bridge / Iconify collection names to Salp `i-collection-name` icon ids. */
export function toIconName(name: string | null | undefined): string {
  const raw = (name ?? '').trim()
  if (!raw) {
    return 'i-lucide-file'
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
  return 'i-lucide-file'
}

export type FileIconAppearance = {
  /** Iconify id, e.g. `i-mdi-cube-outline`. */
  icon: string
  /** Pack accent hex when the path lives under a known pack root. */
  color?: string
  packTypeId?: string
  fileTypeId?: string
}

export type PackTypeInfo = {
  id: string
  defaultPackPath: string
  icon: string
  color: string
  hex: string
}

type FileTypeIconDef = {
  id: string
  icon: string
  packType: string | string[] | null
  matchers: string[]
  scopes?: string[]
  extensions: string[]
  /** Set when features rooted at this type can be duplicated, naming the action. */
  duplicate?: string
}

const FILE_TYPES = fileTypeIconsData as FileTypeIconDef[]
const PACK_TYPES = packTypesData as PackTypeInfo[]

const FILE_TYPE_BY_ID = new Map(FILE_TYPES.map(fileType => [fileType.id, fileType]))

/** What a duplicate of a feature rooted at this file type is called, when it can have one. */
export function fileTypeDuplicateLabel(fileTypeId: string | null | undefined): string | null {
  return (fileTypeId && FILE_TYPE_BY_ID.get(fileTypeId)?.duplicate) || null
}

/** A file type whose features can be copied under a new identifier. */
export type DuplicatableFileType = {
  id: string
  /** What the feature is called, such as `Entity`. */
  label: string
  icon: string
  packType: string
}

/** Every file type with a `duplicate` rule, in catalog order. */
export function duplicatableFileTypes(): DuplicatableFileType[] {
  return FILE_TYPES.flatMap(type => {
    const packType = Array.isArray(type.packType) ? type.packType[0] : type.packType
    return type.duplicate && packType
      ? [
          {
            id: type.id,
            label: type.duplicate,
            icon: toIconName(type.icon),
            packType
          }
        ]
      : []
  })
}

/** Bridge's import destination: first definition scope in its configured pack. */
export function fileImportDirectory(
  fileTypeId: string | null,
  filename: string,
  packRoots: Record<string, string>
): string {
  const extension = `.${filename.split('.').pop()?.toLowerCase()}`
  const candidates = FILE_TYPES.filter(
    type => type.scopes?.length && type.extensions.includes(extension)
  )
  const definition = fileTypeId
    ? FILE_TYPE_BY_ID.get(fileTypeId)
    : extension !== '.json' && extension !== '.jsonc'
      ? candidates[0]
      : undefined
  const scope = definition?.scopes?.[0]
  if (!scope) return ''
  const pack = Array.isArray(definition.packType) ? definition.packType[0] : definition.packType
  const root = packRoots[pack ?? 'behaviorPack']
  return root ? normalizeProjectPath(`${root}/${scope}`) : ''
}

const DEFAULT_PACK_ROOTS: Record<string, string> = Object.fromEntries(
  PACK_TYPES.map(pack => [pack.id, pack.defaultPackPath])
)

const DEFAULT_FILE_ICON = 'mdi-file-outline'

const EXT_ICON_FALLBACKS: Array<{ icon: string; extensions: string[] }> = [
  {
    icon: 'mdi-file-image-outline',
    extensions: ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tga']
  },
  { icon: 'mdi-code-json', extensions: ['.json', '.jsonc'] },
  { icon: 'mdi-volume-high', extensions: ['.mp3', '.wav', '.fsb', '.ogg'] },
  { icon: 'mdi-language-html5', extensions: ['.html'] },
  { icon: 'mdi-language-typescript', extensions: ['.ts', '.tsx'] },
  { icon: 'mdi-language-javascript', extensions: ['.js', '.jsx', '.mjs', '.cjs'] },
  { icon: 'mdi-web', extensions: ['.lang'] },
  { icon: 'mdi-function', extensions: ['.mcfunction'] },
  { icon: 'mdi-language-markdown', extensions: ['.md', '.markdown'] }
]

const ICON_BY_EXTENSION = new Map(
  EXT_ICON_FALLBACKS.flatMap(({ icon, extensions }) =>
    extensions.map(extension => [extension, icon] as const)
  )
)

export function resolvePackRoots(
  packRoots?: Record<string, string> | null
): Record<string, string> {
  return {
    ...DEFAULT_PACK_ROOTS,
    ...(packRoots ?? {})
  }
}

/** Longest matching pack root wins (e.g. `BP` over ``). */
export function packTypeForPath(
  path: string,
  packRoots?: Record<string, string> | null
): PackTypeInfo | undefined {
  const normalized = normalizeProjectPath(path)
  let best: PackTypeInfo | undefined
  let bestLength = 0
  for (const pack of PACK_TYPES) {
    const root = packRoots?.[pack.id] ?? pack.defaultPackPath
    let start = 0
    let end = root.length
    while (start < end && root[start] === '/') start++
    while (end > start && root[end - 1] === '/') end--
    const length = end - start
    if (length <= bestLength) continue
    if (normalized.length !== length && normalized[length] !== '/') continue
    if (!normalized.startsWith(length === root.length ? root : root.slice(start, end))) continue
    best = pack
    bestLength = length
  }
  return best
}

function defaultIconForPath(path: string): string {
  const dot = path.lastIndexOf('.')
  // A leading dot names the file (`.gitignore`); it starts no extension.
  if (dot <= path.lastIndexOf('/') + 1) return DEFAULT_FILE_ICON
  return ICON_BY_EXTENSION.get(path.slice(dot).toLowerCase()) ?? DEFAULT_FILE_ICON
}

/** The catalog icon of a file type (`attachable` → `i-mdi-hat-fedora`), as files of it show. */
export function fileTypeIcon(fileTypeId: string): string {
  return toIconName(FILE_TYPE_BY_ID.get(fileTypeId)?.icon ?? DEFAULT_FILE_ICON)
}

export function resolveFileIcon(
  path: string,
  packRoots?: Record<string, string> | null,
  fileTypeId?: string | null
): FileIconAppearance {
  const pack = packTypeForPath(path, packRoots)
  const fileType = fileTypeId ? FILE_TYPE_BY_ID.get(fileTypeId) : undefined
  const icon = toIconName(fileType?.icon ?? defaultIconForPath(path))
  return {
    icon,
    color: pack?.hex,
    packTypeId: pack?.id,
    fileTypeId: fileType?.id
  }
}

export function resolveDirectoryIcon(
  path: string,
  expanded: boolean,
  packRoots?: Record<string, string> | null
): FileIconAppearance {
  const pack = packTypeForPath(path, packRoots)
  return {
    icon: expanded ? 'i-lucide-folder-open' : 'i-lucide-folder',
    color: pack?.hex,
    packTypeId: pack?.id
  }
}
