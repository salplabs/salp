import { createLifetime } from '~/runtime/owner'
import {
  createMemo,
  createRoot,
  createSignal,
  getOwner,
  type Accessor,
  type Owner
} from '@solidjs/signals'
import {
  DEFAULT_EDITOR_PANEL_CACHE_CAPACITY,
  EDITOR_PANEL_CACHE_CAPACITY_KEY,
  editorPanelLayoutCache
} from '../workbench/panels/editorPanelLayoutCache'

import {
  browserStorage,
  readStored,
  removeStored,
  writeStored,
  type PersistentStorage
} from './persistentStorage'

export type PreferenceValues = {
  editorPanelCacheCapacity: number
  trashRetentionDays: number
  fontSize: number
  editorFontFamily: string
  editorLineHeight: 'compact' | 'comfortable' | 'relaxed'
  editorLineNumbers: boolean
  editorWordWrap: boolean
  editorActiveLine: boolean
  editorWhitespace: boolean
  editorFolding: boolean
  editorCloseBrackets: boolean
  editorIndentGuides: boolean
  editorBracketPairColors: boolean
  editorCodeLens: boolean
  editorLinkedEditing: boolean
  editorMinimap: boolean
  editorScrollbarMarks: boolean
  editorScreenReader: boolean
  editorGpuRendering: boolean
  editorStickyScroll: boolean
  editorStickyScrollLines: number
  editorGitChanges: boolean
  defaultSidebarSide: 'left' | 'right'
  motion: 'system' | 'reduce' | 'full'
  tabSize: number
  autoSave: 'off' | 'focusChange'
  savedTabGroupSync: 'live' | 'manual'
  openSavedGroupForFile: boolean
  explorerUnusedHints: boolean
  defaultBuildProfile: string
  askBuildProfile: boolean
  previewLocale: string
  vanillaEdition: 'stable' | 'preview'
  vanillaVersion: string
  watchBuilds: boolean
  worldSyncBackup: boolean
  formatOnSaveJson: boolean
  formatOnSaveJsonc: boolean
  formatOnSaveMcfunction: boolean
  formatOnSaveScript: boolean
  worldRenderDistance: number
  worldFarDistance: number
  agentAccess: 'ask' | 'auto' | 'full'
  agentToolActivity: 'all' | 'quiet' | 'hidden' | 'zen'
  agentSuggestions: boolean
  updateChannel: 'stable' | 'beta' | 'nightly'
  editorWorkflow: 'artist' | 'balanced' | 'coder' | 'custom'
}
export type PreferenceId = keyof PreferenceValues
type PreferenceDefinition<T = string | number | boolean> = {
  key: string
  section: string
  /** Card within the section; see IDE_SETTINGS_SECTIONS for order and titles. */
  group: string
  label: string
  description?: string
  /** Extra search terms that do not appear in the label or description. */
  keywords?: string
  kind: 'number' | 'text' | 'secret' | 'boolean' | 'select'
  default: T
  min?: number
  max?: number
  /** Input hint for text settings. */
  placeholder?: string
  /** Unit shown after numeric values. */
  unit?: string
  options?: readonly { label: string; value: string; description?: string }[]
}
export const IDE_PREFERENCES: { [K in PreferenceId]: PreferenceDefinition<PreferenceValues[K]> } = {
  defaultSidebarSide: {
    key: 'salp-ide-default-sidebar-side',
    section: 'appearance',
    group: 'layout',
    label: 'Default sidebar side',
    description:
      'Dock Explorer and other sidebar panels on this side, with Salp Agent opposite. Changing this mirrors the current layout; individual panel moves remain saved.',
    keywords: 'dock panel explorer left right agent',
    kind: 'select',
    default: 'left',
    options: [
      { label: 'Left', value: 'left' },
      { label: 'Right', value: 'right' }
    ]
  },
  motion: {
    key: 'salp-ide-motion',
    section: 'appearance',
    group: 'layout',
    label: 'Motion',
    description:
      "Animations for windows, menus and panels. System follows your operating system's reduced motion setting.",
    keywords: 'animation reduce accessibility transitions',
    kind: 'select',
    default: 'system',
    options: [
      { label: 'System', value: 'system' },
      { label: 'Reduced', value: 'reduce' },
      { label: 'Full', value: 'full' }
    ]
  },
  fontSize: {
    key: 'salp-ide-editor-font-size',
    section: 'editor',
    group: 'typography',
    label: 'Font size',
    description: 'Text size of code and JSON source editors.',
    keywords: 'zoom text',
    kind: 'number',
    default: 13,
    min: 10,
    max: 24,
    unit: 'px'
  },
  editorFontFamily: {
    key: 'salp-ide-editor-font-family',
    section: 'editor',
    group: 'typography',
    label: 'Font family',
    description:
      'A comma-separated list of installed fonts. Leave empty for the built-in monospace font.',
    keywords: 'typeface ligatures monospace',
    kind: 'text',
    default: '',
    placeholder: 'JetBrains Mono, Fira Code'
  },
  editorLineHeight: {
    key: 'salp-ide-editor-line-height',
    section: 'editor',
    group: 'typography',
    label: 'Line spacing',
    keywords: 'line height density',
    kind: 'select',
    default: 'comfortable',
    options: [
      { label: 'Compact', value: 'compact' },
      { label: 'Comfortable', value: 'comfortable' },
      { label: 'Relaxed', value: 'relaxed' }
    ]
  },
  editorLineNumbers: {
    key: 'salp-ide-editor-line-numbers',
    section: 'editor',
    group: 'display',
    label: 'Line numbers',
    description: 'Show line numbers in the gutter.',
    keywords: 'gutter',
    kind: 'boolean',
    default: true
  },
  editorWordWrap: {
    key: 'salp-ide-editor-word-wrap',
    section: 'editor',
    group: 'display',
    label: 'Word wrap',
    description: 'Wrap long lines at the edge of the editor instead of scrolling horizontally.',
    keywords: 'soft wrap line wrapping',
    kind: 'boolean',
    default: false
  },
  editorActiveLine: {
    key: 'salp-ide-editor-active-line',
    section: 'editor',
    group: 'display',
    label: 'Highlight current line',
    keywords: 'active line cursor',
    kind: 'boolean',
    default: true
  },
  editorWhitespace: {
    key: 'salp-ide-editor-whitespace',
    section: 'editor',
    group: 'display',
    label: 'Show whitespace',
    description: 'Render spaces and tabs as faint markers.',
    keywords: 'render whitespace tabs spaces invisible characters',
    kind: 'boolean',
    default: false
  },
  editorIndentGuides: {
    key: 'salp-ide-editor-indent-guides',
    section: 'editor',
    group: 'display',
    label: 'Indent guides',
    description: 'Draw a line at each indentation level and highlight the block around the cursor.',
    keywords: 'indentation lines rulers scope block nesting',
    kind: 'boolean',
    default: true
  },
  editorBracketPairColors: {
    key: 'salp-ide-editor-bracket-pair-colors',
    section: 'editor',
    group: 'display',
    label: 'Bracket pair colors',
    description: 'Color matching brackets by nesting depth.',
    keywords: 'bracket pair colorization rainbow braces parentheses nesting',
    kind: 'boolean',
    default: true
  },
  editorCodeLens: {
    key: 'salp-ide-editor-code-lens',
    section: 'editor',
    group: 'display',
    label: 'CodeLens',
    description: 'Show the number of connected project files above each definition.',
    keywords: 'connected files references usage count calls',
    kind: 'boolean',
    default: true
  },
  editorLinkedEditing: {
    key: 'salp-ide-editor-linked-editing',
    section: 'editor',
    group: 'display',
    label: 'Linked editing',
    description: 'Edit matching temporary names together in the same Molang expression.',
    keywords: 'linked rename temp variable',
    kind: 'boolean',
    default: true
  },
  editorMinimap: {
    key: 'salp-ide-editor-minimap',
    section: 'editor',
    group: 'display',
    label: 'Minimap',
    description: 'Show a miniature view of the code on wide screens.',
    keywords: 'map overview scroll marks',
    kind: 'boolean',
    default: true
  },
  editorScrollbarMarks: {
    key: 'salp-ide-editor-scrollbar-marks',
    section: 'editor',
    group: 'display',
    label: 'Scrollbar marks',
    description: 'Show problems, matches and Git changes beside the scrollbar.',
    keywords: 'map overview scroll marks',
    kind: 'boolean',
    default: true
  },
  editorScreenReader: {
    key: 'salp-ide-editor-screen-reader',
    section: 'editor',
    group: 'display',
    label: 'Screen reader mode',
    description: 'Keep visible code in the page for reading, even when GPU rendering is enabled.',
    keywords: 'accessibility voiceover talkback text dom',
    kind: 'boolean',
    default: false
  },
  editorGpuRendering: {
    key: 'salp-ide-editor-gpu-rendering',
    section: 'editor',
    group: 'display',
    label: 'GPU rendering',
    description:
      'Draw code with the graphics card where the system supports it. Screen reader mode takes priority.',
    keywords: 'webgpu graphics hardware acceleration performance accessibility screen reader',
    kind: 'boolean',
    default: true
  },
  editorStickyScroll: {
    key: 'salp-ide-editor-sticky-scroll',
    section: 'editor',
    group: 'display',
    label: 'Sticky scroll',
    description:
      'Keep the header lines of enclosing objects and functions at the top while scrolling.',
    keywords: 'pinned headers scope sticky lines',
    kind: 'boolean',
    default: false
  },
  editorStickyScrollLines: {
    key: 'salp-ide-editor-sticky-scroll-lines',
    section: 'editor',
    group: 'display',
    label: 'Sticky scroll lines',
    description:
      'Most header lines kept at the top. Short editors pin fewer so code stays visible.',
    keywords: 'pinned headers scope sticky maximum count',
    kind: 'number',
    default: 3,
    min: 1,
    max: 5,
    unit: 'lines'
  },
  editorGitChanges: {
    key: 'salp-ide-editor-git-changes',
    section: 'editor',
    group: 'display',
    label: 'Git change markers',
    description: 'Mark added, changed and removed lines against the staged version in the gutter.',
    keywords: 'git diff gutter scm source control decorations modified',
    kind: 'boolean',
    default: true
  },
  editorFolding: {
    key: 'salp-ide-editor-folding',
    section: 'editor',
    group: 'display',
    label: 'Code folding',
    description: 'Show fold controls in the gutter. Folding shortcuts keep working when hidden.',
    keywords: 'collapse fold gutter',
    kind: 'boolean',
    default: true
  },
  tabSize: {
    key: 'salp-ide-editor-tab-size',
    section: 'editor',
    group: 'editing',
    label: 'Tab size',
    description: 'How many columns wide a tab looks. Files are not changed.',
    keywords: 'indent indentation spaces',
    kind: 'number',
    default: 4,
    min: 1,
    max: 8
  },
  editorCloseBrackets: {
    key: 'salp-ide-editor-close-brackets',
    section: 'editor',
    group: 'editing',
    label: 'Auto-close brackets and quotes',
    keywords: 'pair autoclose parentheses braces',
    kind: 'boolean',
    default: true
  },
  formatOnSaveJson: {
    key: 'salp-ide-format-json-on-save',
    section: 'editor',
    group: 'formatting',
    label: 'Format JSON on save',
    keywords: 'prettier format',
    kind: 'boolean',
    default: true
  },
  formatOnSaveJsonc: {
    key: 'salp-ide-format-jsonc-on-save',
    section: 'editor',
    group: 'formatting',
    label: 'Format JSONC on save',
    keywords: 'prettier format comments',
    kind: 'boolean',
    default: true
  },
  formatOnSaveMcfunction: {
    key: 'salp-ide-format-mcfunction-on-save',
    section: 'editor',
    group: 'formatting',
    label: 'Format mcfunction on save',
    keywords: 'commands format',
    kind: 'boolean',
    default: true
  },
  formatOnSaveScript: {
    key: 'salp-ide-format-script-on-save',
    section: 'editor',
    group: 'formatting',
    label: 'Format JavaScript and TypeScript on save',
    keywords: 'js ts jsx tsx script oxfmt prettier format',
    kind: 'boolean',
    default: true
  },
  editorWorkflow: {
    key: 'salp-ide-editor-workflow',
    section: 'editors',
    group: 'workflow',
    label: 'How you work',
    description:
      'Picks the editor that opens when you open a file. Open With always offers every editor.',
    keywords:
      'visual hybrid code artist balanced coder custom default editor opener visual studio text workflow',
    kind: 'select',
    default: 'balanced',
    options: [
      { label: 'Visual', value: 'artist' },
      { label: 'Hybrid', value: 'balanced' },
      { label: 'Code', value: 'coder' },
      { label: 'Custom', value: 'custom' }
    ]
  },
  autoSave: {
    key: 'salp-ide-auto-save',
    section: 'files',
    group: 'saving',
    label: 'Auto save',
    description: 'Save every changed file when you switch to another app or window.',
    keywords: 'autosave save automatically',
    kind: 'select',
    default: 'off',
    options: [
      { label: 'Off', value: 'off' },
      { label: 'When Salp loses focus', value: 'focusChange' }
    ]
  },
  savedTabGroupSync: {
    key: 'salp-ide-saved-tab-group-sync',
    section: 'files',
    group: 'tab-groups',
    label: 'Saved tab group sync',
    description:
      'Live updates saved groups as tabs are added, removed, or reordered. Manual keeps the saved collection unchanged until you choose Save Tab Group.',
    keywords: 'bookmark',
    kind: 'select',
    default: 'live',
    options: [
      { label: 'Live', value: 'live' },
      { label: 'Manual', value: 'manual' }
    ]
  },
  openSavedGroupForFile: {
    key: 'salp-ide-open-saved-group-for-file',
    section: 'files',
    group: 'tab-groups',
    label: 'Open saved tab groups for files',
    description:
      'Open a matching saved tab group and select the file. Prefer an already-open group, otherwise the most recently updated.',
    keywords: 'bookmark',
    kind: 'boolean',
    default: true
  },
  explorerUnusedHints: {
    key: 'salp-ide-explorer-unused-hints',
    section: 'files',
    group: 'explorer',
    label: 'Mark unused files',
    description:
      'Fade textures, sounds, models, animations, render controllers, particles, loot tables and trade tables nothing in the project references. List files used elsewhere under salp.check.usedElsewhere in config.json.',
    keywords: 'unreferenced orphan dead assets explorer usedElsewhere',
    kind: 'boolean',
    default: true
  },
  editorPanelCacheCapacity: {
    key: EDITOR_PANEL_CACHE_CAPACITY_KEY,
    section: 'files',
    group: 'layout-memory',
    label: 'Cached editor panel layouts',
    description:
      'Remember panel visibility, selected panel, and sizes per file and editor type. Oldest entries are evicted first. Set to 0 to disable and clear the cache.',
    keywords: 'remember panels sizes',
    kind: 'number',
    default: DEFAULT_EDITOR_PANEL_CACHE_CAPACITY,
    min: 0,
    max: 5000,
    unit: 'layouts'
  },
  trashRetentionDays: {
    key: 'salp-ide-trash-retention-days',
    section: 'files',
    group: 'project-trash',
    label: 'Empty Project Trash automatically',
    description:
      'Permanently delete Trash items that have been in a project longer than this many days. Checked when a project opens or its Trash is viewed. Set to 0 to keep items until you delete them.',
    keywords: 'trash recycle bin clear purge retention cleanup deleted files days',
    kind: 'number',
    default: 0,
    min: 0,
    max: 365,
    unit: 'days'
  },
  defaultBuildProfile: {
    key: 'salp-ide-default-build-profile',
    section: 'build',
    group: 'defaults',
    label: 'Default build profile',
    description:
      'Used by projects you have not picked a profile for. Projects can define more profiles in config.json.',
    keywords: 'compiler debug production mode development release profile dev',
    kind: 'select',
    default: 'dev',
    options: [
      { label: 'dev', value: 'dev', description: 'Debug to Minecraft' },
      { label: 'server', value: 'server', description: 'Debug to Dedicated Server' },
      { label: 'device', value: 'device', description: 'Debug to Phone or tablet' },
      { label: 'release', value: 'release', description: 'Production to target/release' }
    ]
  },
  askBuildProfile: {
    key: 'salp-ide-ask-build-profile',
    section: 'build',
    group: 'defaults',
    label: 'Ask where to test on the next build',
    description:
      'Build asks whether to test in Minecraft on this computer, on the Dedicated Server or on a phone, and picks that profile.',
    keywords:
      'build method target dedicated server bds phone device qr live export com.mojang profile',
    kind: 'boolean',
    default: true
  },
  watchBuilds: {
    key: 'salp-ide-watch-builds',
    section: 'build',
    group: 'defaults',
    label: 'Rebuild when files change',
    description: 'Run a development build automatically after files are saved.',
    keywords: 'watch compile automatic',
    kind: 'boolean',
    default: true
  },
  previewLocale: {
    key: 'salp-ide-preview-locale',
    section: 'preview',
    group: 'localization',
    label: 'Preview locale',
    kind: 'text',
    default: 'en_US',
    placeholder: 'en_US',
    description:
      'Used for translation keys in Dialogue Studio and other previews. Defaults to en_US when empty.',
    keywords: 'language translation lang'
  },
  vanillaEdition: {
    key: 'salp-ide-vanilla-edition',
    section: 'vanilla',
    group: 'source',
    label: 'Edition',
    description: 'Vanilla packs come from this edition of Minecraft.',
    keywords: 'stable preview beta samples bedrock',
    kind: 'select',
    default: 'stable',
    options: [
      { label: 'Stable', value: 'stable', description: 'The current Minecraft release' },
      { label: 'Preview', value: 'preview', description: 'Matches Minecraft Preview' }
    ]
  },
  vanillaVersion: {
    key: 'salp-ide-vanilla-version',
    section: 'vanilla',
    group: 'source',
    label: 'Release',
    description:
      'Select a release, then install it. Changing the edition or release never starts a download.',
    keywords: 'pin release samples',
    kind: 'select',
    default: ''
  },
  worldSyncBackup: {
    key: 'salp-ide-world-sync-backup',
    section: 'worlds',
    group: 'sync',
    label: 'Backup on overwrite',
    description: 'Keep a copy of a world before syncing replaces it.',
    keywords: 'world sync safety',
    kind: 'boolean',
    default: false
  },
  worldRenderDistance: {
    key: 'salp-ide-world-render-distance',
    section: 'worlds',
    group: 'preview',
    label: 'World preview render distance',
    description: 'Chunks streamed around the camera in the world editor.',
    keywords: 'chunks view distance performance',
    kind: 'number',
    default: 3,
    min: 1,
    max: 12,
    unit: 'chunks'
  },
  worldFarDistance: {
    key: 'salp-ide-world-far-distance',
    section: 'worlds',
    group: 'preview',
    label: 'World preview far distance',
    description:
      'Chunks of simplified distant terrain shown beyond the render distance. Set it to the render distance or less to turn it off.',
    keywords: 'chunks view distance level of detail lod horizon performance',
    kind: 'number',
    default: 20,
    min: 0,
    max: 120,
    unit: 'chunks'
  },
  agentAccess: {
    key: 'salp-ide-agent-access',
    section: 'agents',
    group: 'permissions',
    label: 'Access for new threads',
    description:
      'Whether agents ask before they run commands or use your own Claude Code and Codex tools. With Auto, Claude Code or Codex reviews each step and asks when it is unsure. File edits always wait for you as a draft.',
    keywords: 'claude codex shell command permissions approval auto run ai',
    kind: 'select',
    default: 'ask',
    options: [
      { label: 'Ask first', value: 'ask' },
      { label: 'Auto', value: 'auto' },
      { label: 'Full access', value: 'full' }
    ]
  },
  agentToolActivity: {
    key: 'salp-ide-agent-tool-activity',
    section: 'agents',
    group: 'conversation',
    label: 'Tool activity',
    description:
      'How much of an agent’s work its thread shows. Zen shows only answers and changed files.',
    keywords: 'claude codex steps thinking reasoning zen quiet hide ai',
    kind: 'select',
    default: 'all',
    options: [
      { label: 'Show all', value: 'all' },
      { label: 'Hide successful', value: 'quiet' },
      { label: 'Hide all', value: 'hidden' },
      { label: 'Zen', value: 'zen' }
    ]
  },
  agentSuggestions: {
    key: 'salp-ide-agent-suggestions',
    section: 'agents',
    group: 'conversation',
    label: 'Suggest the next message',
    description:
      'After a reply, Claude Code predicts what you may say next. Tab accepts it. Each suggestion is an extra model request that counts towards your plan. Codex has no suggestions.',
    keywords: 'claude prompt suggestion predict tab autocomplete tokens usage ai',
    kind: 'boolean',
    default: false
  },
  updateChannel: {
    key: 'salp-ide-update-channel',
    section: 'updates',
    group: 'channel',
    label: 'Update channel',
    description:
      'Salp IDE checks this channel after launch and when you change it. Each channel also receives newer releases from the more stable ones. After switching to a more stable channel, Status offers its latest release, even when that is older than your build.',
    keywords: 'upgrade release beta nightly prerelease version',
    kind: 'select',
    default: 'stable',
    options: [
      { label: 'Stable', value: 'stable', description: 'Tested releases' },
      {
        label: 'Beta',
        value: 'beta',
        description: 'Release candidates before each stable release'
      },
      {
        label: 'Nightly',
        value: 'nightly',
        description: 'Built from the latest changes; may break'
      }
    ]
  }
}

/** Desktop-only page; the browser IDE always serves its current build. */
export const UPDATES_SETTINGS_SECTION: SettingsSectionDefinition = {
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
}

type SettingsSectionDefinition = {
  id: string
  label: string
  icon: string
  /** Navigation category: workbench, project or integrations. */
  category: string
  description?: string
  groups: readonly { id: string; label: string; description?: string }[]
}

export const IDE_SETTINGS_CATEGORIES = [
  { id: 'workbench', label: 'Workbench' },
  { id: 'project', label: 'Project' },
  { id: 'integrations', label: 'Integrations' }
] as const

export const IDE_SETTINGS_SECTIONS: SettingsSectionDefinition[] = [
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
]

function normalizePreference(definition: PreferenceDefinition, value: unknown) {
  if (definition.kind === 'number') {
    const number =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim()
          ? Number(value)
          : NaN
    if (!Number.isFinite(number)) return definition.default
    return Math.min(
      definition.max ?? Infinity,
      Math.max(definition.min ?? -Infinity, Math.round(number))
    )
  }
  if (definition.kind === 'boolean') {
    if (value === true || value === 'true') return true
    if (value === false || value === 'false') return false
    return definition.default
  }
  if (typeof value !== 'string') return definition.default
  if (definition.options && !definition.options.some(option => option.value === value))
    return definition.default
  return value
}

/**
 * Carries the old "Test builds" answer over: Build tests with a profile now,
 * so a chosen method becomes the default profile and isn't asked again.
 */
function migrateBuildMethod(storage: PersistentStorage | null) {
  const OLD = 'salp-ide-build-method'
  const method = readStored(storage, OLD)
  if (method === null) return
  removeStored(storage, OLD)
  const profile = ({ minecraft: 'dev', server: 'server', device: 'device' } as const)[
    method as 'minecraft' | 'server' | 'device'
  ]
  if (!profile) return
  if (readStored(storage, IDE_PREFERENCES.askBuildProfile.key) === null)
    writeStored(storage, IDE_PREFERENCES.askBuildProfile.key, 'false')
  if (readStored(storage, IDE_PREFERENCES.defaultBuildProfile.key) === null)
    writeStored(storage, IDE_PREFERENCES.defaultBuildProfile.key, profile)
}

export function createPreferenceStore(storage = browserStorage(), parent: Owner | null = null) {
  const lifetime = createLifetime(parent)
  migrateBuildMethod(storage)
  return lifetime.run(() => {
    let current = Object.fromEntries(
      Object.entries(IDE_PREFERENCES).map(([id, definition]) => [
        id,
        normalizePreference(definition, readStored(storage, definition.key))
      ])
    ) as PreferenceValues
    const [read, publish] = createSignal<Readonly<PreferenceValues>>(current)
    const listeners = new Set<(values: Readonly<PreferenceValues>, changed: PreferenceId) => void>()
    const values = Object.fromEntries(
      (Object.keys(IDE_PREFERENCES) as PreferenceId[]).map(id => [id, createMemo(() => read()[id])])
    ) as unknown as { [K in PreferenceId]: Accessor<PreferenceValues[K]> }
    function update<K extends PreferenceId>(id: K, next: PreferenceValues[K]): void {
      if (!lifetime.active) return
      const definition = IDE_PREFERENCES[id]
      const normalized = normalizePreference(definition, next) as PreferenceValues[K]
      if (Object.is(current[id], normalized)) return
      current = { ...current, [id]: normalized }
      writeStored(storage, definition.key, String(normalized))
      if (id === 'editorPanelCacheCapacity' && storage === browserStorage())
        editorPanelLayoutCache().resize(Number(normalized))
      publish(current)
      for (const listener of [...listeners]) listener(current, id)
    }
    /** Plain listeners let framework-independent views, such as the code editor, follow changes synchronously. */
    function subscribe(
      listener: (values: Readonly<PreferenceValues>, changed: PreferenceId) => void
    ) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
    function reset(id: PreferenceId) {
      if (!lifetime.active) return
      update(id, IDE_PREFERENCES[id].default as never)
      // Whoever goes back to the default also gets a later one.
      removeStored(storage, IDE_PREFERENCES[id].key)
    }
    return {
      values,
      snapshot: (): Readonly<PreferenceValues> => current,
      update,
      reset,
      subscribe,
      dispose: () => {
        listeners.clear()
        lifetime.dispose()
      }
    }
  })
}

/**
 * Parent of the shared store's root, created with the module. The store is
 * created on first use, which can be inside an effect callback, where Solid
 * does not allow an unowned root.
 */
const sharedOwner = createRoot(() => getOwner())
let store: ReturnType<typeof createPreferenceStore> | undefined
function preferenceStore() {
  return (store ??= createPreferenceStore(browserStorage(), sharedOwner))
}
export function usePreferenceValues() {
  return preferenceStore().values
}
export function preferenceSnapshot() {
  return preferenceStore().snapshot()
}
export function updatePreference<K extends PreferenceId>(key: K, value: PreferenceValues[K]) {
  preferenceStore().update(key, value)
}
export function resetPreference(key: PreferenceId) {
  preferenceStore().reset(key)
}
export function subscribePreferences(
  listener: (values: Readonly<PreferenceValues>, changed: PreferenceId) => void
) {
  return preferenceStore().subscribe(listener)
}

/** Tells whether the GPU may draw, now and whenever the user changes that. */
export function watchGpuPreference(update: (isWanted: boolean) => void): () => void {
  update(useEditorGpu())
  return subscribePreferences((_, changed) => {
    if (changed === 'editorGpuRendering' || changed === 'editorScreenReader') update(useEditorGpu())
  })
}

export function useEditorGpu(): boolean {
  const prefs = preferenceSnapshot()
  return prefs.editorGpuRendering && !prefs.editorScreenReader
}
