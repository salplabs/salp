import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'

/** Pack kinds in the order their icon best represents a project. */
const ICON_PACK_ORDER = ['resourcePack', 'behaviorPack', 'skinPack', 'worldTemplate']

type IconSource = Pick<ProjectFileSystem, 'readText' | 'readBytes'>

function packDirectories(configText: string): string[] {
  let config: unknown
  try {
    config = JSON.parse(configText.replace(/^\s*\/\/.*$|^\uFEFF/gm, ''))
  } catch {
    return []
  }
  const packs = (config as { packs?: unknown } | null)?.packs
  if (!packs || typeof packs !== 'object') return []
  const entries = Object.entries(packs as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string'
  )
  const rank = (kind: string) => {
    const index = ICON_PACK_ORDER.indexOf(kind)
    return index === -1 ? ICON_PACK_ORDER.length : index
  }
  return entries
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([, dir]) => dir.replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter(dir => dir && !dir.startsWith('..') && !dir.startsWith('/'))
}

/** Reads the first `pack_icon.png` declared by the project's `config.json` packs. */
export async function readProjectPackIcon(fs: IconSource): Promise<Uint8Array | null> {
  let configText: string
  try {
    configText = await fs.readText('config.json')
  } catch {
    return null
  }
  for (const dir of packDirectories(configText)) {
    try {
      const bytes = await fs.readBytes(`${dir}/pack_icon.png`)
      if (bytes.byteLength > 0) return bytes
    } catch {
      // Packs without an icon fall through to the next one.
    }
  }
  return null
}
