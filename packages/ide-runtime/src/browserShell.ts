/**
 * Narrow browser shell helpers used by the IDE chrome before a project opens:
 * extensions/themes, path utils, light parsers, Minecraft launch, world config defaults.
 * Deep session/LSP/WASM adapters stay on `@salpland/ide-runtime/browser`.
 */
export {
  EXTENSION_JSON_LIMIT,
  EXTENSION_ROOT_PATH,
  UI_THEME_ROLES,
  EDITOR_SYNTAX_ROLES,
  EDITOR_BRACKET_COLOR_COUNT,
  builtinThemeKey,
  createGlobalExtensionStore,
  createWebGlobalExtensionStore,
  discoverExtensions,
  extensionThemeKey,
  mergeExtensionSnapshots,
  scopedExtensionStore,
  themeRefKey
} from './extensions'
export type {
  ExtensionFileStore,
  ExtensionScope,
  ExtensionSnapshot,
  ExtensionSource
} from './extensions'

export {
  normalizeProjectPath,
  joinProjectPath,
  splitProjectPath,
  parentProjectPath,
  entryName,
  isProjectPathEqualOrUnder,
  isWindowsDeviceName,
  moveTargetPath,
  portableFolderName,
  windowsNameError
} from './paths'

export { identifierSlug, isNamespacedIdentifier } from './identifiers'
export { langValues, parseLangEntries, upsertLangEntries, type LangEntry } from './langFile'

export {
  EXPLORER_IGNORED_DIR_NAMES,
  EXPLORER_IGNORED_FILE_NAMES,
  shouldShowExplorerEntry
} from './explorerIgnore'

export {
  resolveFileIcon,
  fileTypeIcon,
  fileImportDirectory,
  fileTypeDuplicateLabel,
  duplicatableFileTypes,
  type DuplicatableFileType,
  resolveDirectoryIcon,
  packTypeForPath,
  resolvePackRoots
} from './fileTypeIcons'
export type { FileIconAppearance, PackTypeInfo } from './fileTypeIcons'

export { formatSource, parseJsonc } from './parseJsonc'
export {
  PROJECT_TRASH_ROOT,
  trashProjectPath,
  listProjectTrash,
  restoreProjectTrash,
  purgeProjectTrash,
  purgeExpiredProjectTrash,
  type ProjectTrashEntry
} from './projectTrash'
export { validateMcstructurePath, type McStructurePathOptions } from './mcstructurePath'

export {
  DEFAULT_WORLD_DIRECTORY,
  DEFAULT_WORLD_GLOB,
  configuredWorldDirectories,
  listConfiguredWorlds,
  worldDirectoryFromConfigValue
} from './worldSync'

export {
  minecraftLaunchUri,
  launchMinecraft,
  minecraftWorldUri,
  openMinecraftWorld
} from './minecraft'
export { openExternalUri } from './externalUri'

export type {
  ExtensionRecord,
  ExtensionTheme,
  ThemeDocument,
  OpenedProject,
  WorldEntry,
  SalpDiagnostic,
  NativeTerminalEvent,
  NativeTerminalSession,
  GitDiff
} from './protocolEntry'

export { createFeatureViewResolver, requestFeatureView, resolveFeatureView } from './featureView'
export type {
  FeatureViewCatalog,
  FeatureViewPresentation,
  FeatureViewResolver
} from './featureView'

export { openDocumentationUrl } from './externalLinks'
