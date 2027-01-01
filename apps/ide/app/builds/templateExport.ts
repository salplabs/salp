import type { ExportFormat } from '@salplabs/ide-runtime/protocol'

type WorldArchiveFormat = Extract<ExportFormat, 'mcworld' | 'mctemplate'>
import type { IdeAction, IdeActionEntry } from '~/shell/actions/actions'

/** A world the IDE can package into a Bedrock `.mcworld` or `.mctemplate`. */
export type TemplateExportTarget = {
  name: string
  /** What Minecraft calls an installed world. */
  displayName?: string
  path: string
  location: 'project' | 'minecraft'
}

/** Whether world discovery for the open project has finished, and how. */
export type WorldDiscoveryStatus = 'searching' | 'ready' | 'failed'

const EMPTY_WORLDS_DESCRIPTION: Record<WorldDiscoveryStatus, string> = {
  searching: 'Looking for worlds…',
  ready: 'No worlds found',
  failed: "Couldn't list worlds"
}

/** `text` in lowercase letters and digits, with a hyphen for each run of anything else. */
function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * A world archive's download name, as the service names archives:
 * `<world>[-<label>][-v<version>].<format>`, each part a lowercase slug.
 */
export function archiveDownloadName(
  world: string,
  label: string | undefined,
  version: readonly number[] | undefined,
  format: string
): string {
  const parts = [slug(world) || 'world', label && slug(label), version && `v${version.join('_')}`]
  return `${parts.filter(Boolean).join('-')}.${format}`
}

/**
 * Build menu entry: Export → world archive format → each known world.
 * Project worlds come first, then installed Minecraft worlds. Without worlds
 * the format stays visible but disabled, with the discovery state as its description.
 */
export function worldArchiveMenuAction(
  format: WorldArchiveFormat,
  worlds: readonly TemplateExportTarget[],
  run: (target: TemplateExportTarget) => void | Promise<void>,
  discovery: WorldDiscoveryStatus = 'ready'
): IdeAction {
  const project = worlds.filter(world => world.location === 'project')
  const installed = worlds.filter(world => world.location === 'minecraft')
  const worldAction = (target: TemplateExportTarget): IdeAction => ({
    id: `pack.export.${format}:${target.location}:${target.path}`,
    title: target.displayName ?? target.name,
    category: 'Build',
    icon: target.location === 'project' ? 'i-lucide-map' : 'i-lucide-box',
    keywords: [format, 'world', ...(format === 'mctemplate' ? ['template'] : []), target.name],
    run: () => void run(target)
  })
  const entries: IdeActionEntry[] = [
    ...project.map(worldAction),
    ...(project.length > 0 && installed.length > 0 ? [{ type: 'divider' as const }] : []),
    ...installed.map(worldAction)
  ]
  return {
    id: `pack.export.${format}`,
    title: `.${format}`,
    category: 'Build',
    icon: 'i-lucide-package',
    keywords: [format, 'world', ...(format === 'mctemplate' ? ['template'] : []), 'export'],
    description: worlds.length === 0 ? EMPTY_WORLDS_DESCRIPTION[discovery] : undefined,
    keepWhenEmpty: true,
    submenu: () => [
      {
        id: `pack.export.${format}.worlds`,
        entries,
        actions: []
      }
    ]
  }
}
