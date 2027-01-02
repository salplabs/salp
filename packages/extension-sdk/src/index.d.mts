export {
  assertNoImports,
  buildExtension,
  loadSharedModules,
  type BuildExtensionOptions,
  type BuildExtensionResult,
  type SharedModulesSpec
} from './build.d.mts'
export { extensionTailwindTheme, scopeCss } from './css.d.mts'
export {
  collectPackageFiles,
  copyPackageFiles,
  prepareOutputDir,
  readManifest,
  validContributionPath,
  validateOutputDir,
  type ExtensionManifest
} from './files.d.mts'
export {
  ICON_NAME,
  LOCAL_PREFIXES,
  collectExtensionIcons,
  iconData,
  localIconCollection,
  qualifiedName,
  selectedIconCollections,
  semanticIconNames,
  semanticIconReferences,
  withoutLineStyle,
  type IconCollectionData,
  type IconGlyphData,
  type SemanticIconReference
} from './icons.d.mts'
