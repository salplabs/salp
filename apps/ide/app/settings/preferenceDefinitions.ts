import {
  DEFAULT_EDITOR_PANEL_CACHE_CAPACITY,
  EDITOR_PANEL_CACHE_CAPACITY_KEY
} from '~/workbench/editorPanels/editorPanelLayoutCache'
import { EDITOR_WORKFLOWS } from '~/files/editorDefaults'
import { BUILT_IN_PROFILES, DEFAULT_PROFILE, profileDescription } from '~/builds/buildProfiles'
import { buildChannel, WEB_APP_VERSION } from '~/shell/appInfo'
import type { PreferenceLocation } from './sections'

export type PreferenceDefinition = {
  desktopOnly?: boolean
  key: string
  section: string
  /** Card within the section; see IDE_SETTINGS_SECTIONS for order and titles. */
  group: string
  label: string
  description?: string
  /** Extra search terms that do not appear in the label or description. */
  keywords?: string
  min?: number
  max?: number
  /** Input hint for text settings. */
  placeholder?: string
  /** Unit shown after numeric values. */
  unit?: string
  options?: readonly { label: string; value: string; description?: string }[]
} & (
  | { kind: 'number'; default: number }
  | { kind: 'boolean'; default: boolean }
  | { kind: 'text' | 'secret' | 'select'; default: string }
)

export const IDE_PREFERENCES = {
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
    ] as const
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
    ] as const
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
    ] as const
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
    options: EDITOR_WORKFLOWS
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
    ] as const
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
    ] as const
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
    default: DEFAULT_PROFILE,
    options: BUILT_IN_PROFILES.map(profile => ({
      label: profile.name,
      value: profile.name,
      description: profileDescription(profile)
    }))
  },
  askBuildProfile: {
    desktopOnly: true,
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
    desktopOnly: true,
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
    ] as const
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
    ] as const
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
    ] as const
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
    desktopOnly: true,
    key: 'salp-ide-update-channel',
    section: 'updates',
    group: 'channel',
    label: 'Update channel',
    description:
      'Salp IDE checks this channel after launch and when you change it. Each channel also receives newer releases from the more stable ones. After switching to a more stable channel, Status offers its latest release, even when that is older than your build.',
    keywords: 'upgrade release alpha beta nightly prerelease version',
    kind: 'select',
    // A prerelease would otherwise wait for a stable release that is newer.
    default: buildChannel(WEB_APP_VERSION),
    options: [
      { label: 'Stable', value: 'stable', description: 'Tested releases' },
      {
        label: 'Beta',
        value: 'beta',
        description: 'Alphas, betas and release candidates before each stable release'
      },
      {
        label: 'Nightly',
        value: 'nightly',
        description: 'Built from the latest changes; may break'
      }
    ] as const
  }
} satisfies Record<string, PreferenceDefinition & PreferenceLocation>
