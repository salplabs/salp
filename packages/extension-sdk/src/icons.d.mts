export type IconGlyphData = {
  body: string
  width: number
  height: number
  left?: number
  top?: number
  isLine?: boolean
}

export type IconCollectionData = {
  prefix: string
  icons: Record<string, IconGlyphData>
}

export type SemanticIconReference = {
  name: string
  start: number
  end: number
  jsx: boolean
}

export const LOCAL_PREFIXES: readonly ['lucide', 'mdi', 'simple-icons']
export const ICON_NAME: RegExp

export function qualifiedName(name: string): { prefix: string; name: string }
export function iconData(
  collection: {
    prefix?: string
    width?: number
    height?: number
    icons: Record<
      string,
      { body: string; width?: number; height?: number; left?: number; top?: number }
    >
    aliases?: Record<
      string,
      {
        parent: string
        width?: number
        height?: number
        left?: number
        top?: number
        hFlip?: boolean
        vFlip?: boolean
        rotate?: number
      }
    >
  },
  name: string,
  ancestors?: Set<string>
): IconGlyphData | null
export function withoutLineStyle<T extends IconGlyphData | null>(icon: T): T
export function selectedIconCollections(
  root: string | undefined,
  names: readonly string[]
): IconCollectionData[]
export function localIconCollection(
  root: string | undefined,
  prefix: string
): IconCollectionData | undefined
export function semanticIconReferences(file: string, source: string): SemanticIconReference[]
export function semanticIconNames(file: string, source: string): string[]
export function collectExtensionIcons(options?: {
  files?: Iterable<{ file: string; source: string }>
  manifestIcon?: string
  resolveFrom?: string
}): Record<string, IconGlyphData>
