/** Desktop-only page; the browser IDE always serves its current build. */
export const UPDATES_SETTINGS_SECTION = {
  id: 'updates',
  label: 'Updates',
  icon: 'i-lucide-refresh-cw',
  category: 'workbench',
  description: 'Downloads run in the background. Restart when the update is ready to apply it.',
  groups: [
    { id: 'status', label: 'Status' },
    { id: 'channel', label: 'Update channel' },
    {
      id: 'advanced',
      label: 'Advanced',
      description: 'Recovery options for a release with a serious bug.'
    }
  ]
} as const satisfies SettingsSectionDefinition

export type SettingsSectionDefinition = {
  id: string
  label: string
  icon: string
  category: (typeof IDE_SETTINGS_CATEGORIES)[number]['id']
  description?: string
  groups: readonly { id: string; label: string; description?: string }[]
}

export const IDE_SETTINGS_CATEGORIES = [
  { id: 'workbench', label: 'Workbench' },
  { id: 'project', label: 'Project' },
  { id: 'integrations', label: 'Integrations' }
] as const

export const IDE_SETTINGS_SECTIONS = [
  {
    id: 'appearance',
    label: 'Appearance',
    icon: 'i-lucide-palette',
    category: 'workbench',
    description: 'Color mode, themes and how the workbench is arranged.',
    groups: [
      { id: 'theme', label: 'Theme' },
      { id: 'layout', label: 'Layout and motion' }
    ]
  },
  {
    id: 'editor',
    label: 'Text Editor',
    icon: 'i-lucide-text-cursor-input',
    category: 'workbench',
    description: 'How source files look and behave. Changes apply live to open editors.',
    groups: [
      { id: 'typography', label: 'Typography' },
      { id: 'display', label: 'Display' },
      { id: 'editing', label: 'Editing' },
      { id: 'formatting', label: 'Formatting' }
    ]
  },
  {
    id: 'editors',
    label: 'Default Editors',
    icon: 'i-lucide-app-window',
    category: 'workbench',
    description:
      'Choose which editor opens each Minecraft file type. Open With still lists every editor.',
    groups: [
      { id: 'workflow', label: 'Workflow' },
      {
        id: 'file-types',
        label: 'Per file type',
        description: 'Changing a row switches the workflow to Custom.'
      }
    ]
  },
  {
    id: 'files',
    label: 'Files & Tabs',
    icon: 'i-lucide-files',
    category: 'workbench',
    description: 'Saving, saved tab groups, remembered editor layouts and Project Trash.',
    groups: [
      { id: 'saving', label: 'Saving' },
      { id: 'explorer', label: 'Explorer' },
      { id: 'tab-groups', label: 'Saved tab groups' },
      { id: 'layout-memory', label: 'Layout memory' },
      { id: 'project-trash', label: 'Project Trash' }
    ]
  },
  {
    id: 'keybinds',
    label: 'Keybindings',
    icon: 'i-lucide-keyboard',
    category: 'workbench',
    description: 'Click a shortcut and press new keys. Enter saves, Escape cancels.',
    groups: []
  },
  {
    id: 'build',
    label: 'Build',
    icon: 'i-lucide-hammer',
    category: 'project',
    description: 'Compiler defaults for this IDE.',
    groups: [
      { id: 'project', label: 'This project' },
      { id: 'defaults', label: 'Defaults' }
    ]
  },
  {
    id: 'preview',
    label: 'Preview',
    icon: 'i-lucide-eye',
    category: 'project',
    description: 'Shared values used when previewers resolve Bedrock data.',
    groups: [{ id: 'localization', label: 'Localization' }]
  },
  {
    id: 'vanilla',
    label: 'Vanilla Packs',
    icon: 'i-mdi-minecraft',
    category: 'project',
    description:
      'Cached full release packs for imports, Create Feature and previews. Desktop downloads a release once; web users install its official ZIP.',
    groups: [
      { id: 'source', label: 'Version' },
      { id: 'script-types', label: 'Script API types' },
      { id: 'downloads', label: 'Storage' }
    ]
  },
  {
    id: 'storage',
    label: 'Storage',
    icon: 'i-lucide-hard-drive',
    category: 'project',
    description:
      "Files Salp keeps for itself: downloads and caches on this device, and the open project's salp/.local folder. Caches download or rebuild again when needed.",
    groups: []
  },
  {
    id: 'worlds',
    label: 'Worlds',
    icon: 'i-lucide-globe-2',
    category: 'project',
    description: 'World sync and world preview preferences.',
    groups: [
      { id: 'sync', label: 'Sync' },
      { id: 'minecraft', label: 'Minecraft' },
      { id: 'preview', label: 'World editor' }
    ]
  },
  {
    id: 'agents',
    label: 'Agents',
    icon: 'i-lucide-bot',
    category: 'integrations',
    description:
      'Salp runs the Claude Code and Codex you installed, with your sign-in, settings, skills and tools. Its threads also appear in their history. Salp does not ask for an API key.',
    groups: [
      { id: 'permissions', label: 'Permissions' },
      { id: 'conversation', label: 'Conversation' }
    ]
  }
] as const satisfies readonly SettingsSectionDefinition[]

type Section = (typeof IDE_SETTINGS_SECTIONS)[number] | typeof UPDATES_SETTINGS_SECTION

/** A preference can only appear in a group on its own page. */
export type PreferenceLocation = {
  [Page in Section as Page['id']]: { section: Page['id']; group: Page['groups'][number]['id'] }
}[Section['id']]
