import type { SettingsField, SettingsSection } from './fields'

/** A searchable setting. Fields render their own control; custom entries live on a bespoke page and are revealed there. */
export type SettingsEntry = {
  id: string
  section: string
  group?: string
  label: string
  description?: string
  keywords?: string
  field?: SettingsField
}

/** What builds reload, in Minecraft and on the server. */
export const RELOAD_SETTING = 'reload-after-builds'
/** The server's own choice, in place of the project's. */
export const SERVER_RELOAD_SETTING = 'server-reload'

/** Settings rendered by bespoke pages rather than the preference registry. */
const CUSTOM_SETTINGS: readonly SettingsEntry[] = [
  {
    id: 'color-mode',
    section: 'appearance',
    group: 'theme',
    label: 'Color mode',
    description: 'Light, dark, or follow the system.',
    keywords: 'dark light theme system night'
  },
  {
    id: 'light-theme',
    section: 'appearance',
    group: 'theme',
    label: 'Light theme',
    keywords: 'color scheme extension'
  },
  {
    id: 'dark-theme',
    section: 'appearance',
    group: 'theme',
    label: 'Dark theme',
    keywords: 'color scheme extension night'
  },
  {
    id: 'editor-defaults',
    section: 'editors',
    group: 'file-types',
    label: 'Default editor per file type',
    keywords: 'open with opener studio visual text'
  },
  {
    id: 'project-build-profile',
    section: 'build',
    group: 'project',
    label: 'Project build profile',
    keywords: 'compiler debug production mode development release dev profiles target minecraft'
  },
  {
    id: RELOAD_SETTING,
    section: 'build',
    group: 'project',
    label: 'Reload after builds',
    keywords: 'live hot reload connect minecraft bds dedicated server restart rejoin'
  },
  {
    id: 'clear-editor-layouts',
    section: 'files',
    group: 'layout-memory',
    label: 'Clear cached editor panel layouts',
    keywords: 'reset forget panels'
  },
  {
    id: 'server-edition',
    section: 'dedicated-server',
    label: 'Server edition',
    keywords: 'bds stable preview'
  },
  {
    id: 'server-version',
    section: 'dedicated-server',
    label: 'Server version',
    keywords: 'bds pin release'
  },
  {
    id: 'server-port',
    section: 'dedicated-server',
    label: 'Server port',
    keywords: 'bds network join'
  },
  {
    id: 'server-game-mode',
    section: 'dedicated-server',
    label: 'Game mode',
    keywords: 'creative survival adventure'
  },
  {
    id: 'server-difficulty',
    section: 'dedicated-server',
    label: 'Difficulty',
    keywords: 'peaceful easy normal hard'
  },
  { id: 'server-cheats', section: 'dedicated-server', label: 'Allow cheats', keywords: 'commands' },
  {
    id: 'server-operator',
    section: 'dedicated-server',
    label: 'Make every player an operator',
    keywords: 'op permissions'
  },
  {
    id: 'server-allow-list',
    section: 'dedicated-server',
    label: 'Only allow players on the allow list',
    keywords: 'whitelist allowlist'
  },
  {
    id: SERVER_RELOAD_SETTING,
    section: 'dedicated-server',
    label: 'Server reload after builds',
    keywords: 'restart hot override'
  },
  {
    id: 'server-vm',
    section: 'dedicated-server',
    label: 'Linux virtual machine resources',
    keywords: 'memory cpu ram'
  },
  {
    id: 'server-worlds',
    section: 'dedicated-server',
    label: 'Manage worlds',
    keywords: 'world explorer'
  },
  {
    id: 'server-downloads',
    section: 'dedicated-server',
    label: 'Storage',
    keywords: 'bds servers cache storage disk remove downloads'
  },
  {
    id: 'vanilla-resolved',
    section: 'vanilla',
    group: 'source',
    label: 'Installed vanilla release',
    keywords: 'installed resolved latest release samples download zip'
  },
  {
    id: 'script-types',
    section: 'vanilla',
    group: 'script-types',
    label: 'Script API types',
    keywords: 'minecraft server modules typescript declarations update npm beta'
  },
  {
    id: 'vanilla-downloads',
    section: 'vanilla',
    group: 'downloads',
    label: 'Storage',
    keywords: 'packs cache storage disk remove vanilla downloads'
  },
  {
    id: 'storage-device',
    section: 'storage',
    label: 'Stored on this device',
    keywords: 'cache storage disk remove vanilla bds server size script types extensions downloads'
  },
  {
    id: 'storage-project',
    section: 'storage',
    label: 'Stored in this project',
    keywords: 'cache storage disk remove project salp/.local trash build lint'
  }
]

export const MODIFIED_FILTER = '@modified'

export function isModified(field: SettingsField) {
  return field.default !== undefined && field.value !== field.default
}

/** Registry fields first; `custom` adds the bespoke page entries, which have no comparable value. */
export function settingsEntries(
  fields: readonly SettingsField[],
  sections: readonly SettingsSection[],
  options: { custom?: boolean } = {}
): SettingsEntry[] {
  const available = new Set(sections.map(section => section.id))
  return [
    ...fields.map(field => ({
      id: field.id,
      section: field.section,
      group: field.group,
      label: field.label,
      description: field.description,
      keywords: field.keywords,
      field
    })),
    ...(options.custom === false ? [] : CUSTOM_SETTINGS)
  ].filter(entry => available.has(entry.section))
}

type SettingsQuery = { terms: string[]; modified: boolean }

function parseSettingsQuery(query: string): SettingsQuery {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return {
    terms: words.filter(word => word !== MODIFIED_FILTER),
    modified: words.includes(MODIFIED_FILTER)
  }
}

/** Every term must match; label matches rank first, then section order. */
export function searchSettings(
  entries: readonly SettingsEntry[],
  sections: readonly SettingsSection[],
  query: string
): SettingsEntry[] {
  const { terms, modified } = parseSettingsQuery(query)
  if (!terms.length && !modified) return []
  const sectionOf = new Map(sections.map((section, index) => [section.id, { section, index }]))
  const scored: { entry: SettingsEntry; score: number; order: number }[] = []
  entries.forEach((entry, order) => {
    if (modified && !(entry.field && isModified(entry.field))) return
    const owner = sectionOf.get(entry.section)
    const group = owner?.section.groups?.find(item => item.id === entry.group)?.label ?? ''
    const label = entry.label.toLowerCase()
    const haystack = [
      entry.label,
      entry.description,
      entry.keywords,
      owner?.section.label,
      group,
      entry.field?.options?.map(option => option.label).join(' ')
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    if (!terms.every(term => haystack.includes(term))) return
    const score = terms.reduce(
      (total, term) => total + (label.startsWith(term) ? 4 : label.includes(term) ? 2 : 0),
      0
    )
    scored.push({ entry, score, order: (owner?.index ?? 99) * 1000 + order })
  })
  return scored.sort((a, b) => b.score - a.score || a.order - b.order).map(item => item.entry)
}

/** Groups results by section while keeping the best section first. */
export function groupBySection(entries: readonly SettingsEntry[]) {
  const groups = new Map<string, SettingsEntry[]>()
  for (const entry of entries)
    groups.set(entry.section, [...(groups.get(entry.section) ?? []), entry])
  return [...groups].map(([section, items]) => ({ section, items }))
}
