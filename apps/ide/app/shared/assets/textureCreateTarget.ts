import { normalizeProjectPath, parentProjectPath } from '@salplabs/ide-runtime/browser'

export const TEXTURE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'tga'] as const
export type TextureExtension = (typeof TEXTURE_EXTENSIONS)[number]
export type TextureCreateMode = 'normal' | 'item' | 'block'

export type TextureCreateTarget = {
  mode: TextureCreateMode
  directory: string
  resourceRoot: string
}

/** What the create dialog opens with: a target, and the file name when one was already typed. */
export type TextureCreateDraft = TextureCreateTarget & {
  name?: string
  extension?: TextureExtension
}

export function normalizedPackRoot(root: string | undefined, fallback: string): string {
  return normalizeProjectPath(root || fallback)
}

export function relativeToRoot(path: string, root: string): string | null {
  const normalizedPath = normalizeProjectPath(path)
  const normalizedRoot = normalizeProjectPath(root)
  if (!normalizedRoot) return normalizedPath
  if (normalizedPath === normalizedRoot) return ''
  if (normalizedPath.startsWith(`${normalizedRoot}/`)) {
    return normalizedPath.slice(normalizedRoot.length + 1)
  }
  return null
}

/** Infer the creation mode from a project-relative Explorer directory. */
export function textureCreateTargetForDirectory(
  directory: string,
  packRoots: Record<string, string> = {}
): TextureCreateTarget {
  const resourceRoot = normalizedPackRoot(packRoots.resourcePack, 'RP')
  const normalizedDirectory = normalizeProjectPath(directory)
  const relative = relativeToRoot(normalizedDirectory, resourceRoot)
  const segments = relative?.split('/').filter(Boolean) ?? []
  let mode: TextureCreateMode = 'normal'
  if (segments[0] === 'textures') {
    const category = segments.slice(1).find(segment => segment === 'items' || segment === 'blocks')
    if (category === 'items') mode = 'item'
    if (category === 'blocks') mode = 'block'
  }
  return {
    mode,
    directory: normalizedDirectory,
    resourceRoot
  }
}

export function textureCreateTargetForPath(
  path: string,
  kind: 'file' | 'directory',
  packRoots: Record<string, string> = {}
): TextureCreateTarget {
  const directory = kind === 'directory' ? path : parentProjectPath(path)
  return textureCreateTargetForDirectory(directory, packRoots)
}

/** Split `stone.png` into its stem and texture extension; null for any other file. */
export function splitTextureFileName(
  name: string
): { stem: string; extension: TextureExtension } | null {
  const dot = name.lastIndexOf('.')
  const extension = TEXTURE_EXTENSIONS.find(value => value === name.slice(dot + 1).toLowerCase())
  return dot >= 0 && extension ? { stem: name.slice(0, dot), extension } : null
}
