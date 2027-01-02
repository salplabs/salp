export type ExtensionManifest = {
  $schema?: string
  id: string
  name: string
  version: string
  description?: string
  icon?: string
  projectGlobal?: boolean
  contributes?: {
    themes?: Array<{ id: string; label: string; path: string }>
    languages?: Array<{ id: string; extensions: string[]; path?: string }>
    loaders?: Array<{ name: string; path?: string; language?: string }>
    transformers?: Array<{ name: string; path: string }>
    finalizers?: Array<{ name: string; path: string }>
    rules?: Array<{ name: string; path: string }>
    ui?: { path: string }
  }
}

export function toPosixPath(path: string): string
export function validContributionPath(path: string): boolean
export function readManifest(sourceDir: string): ExtensionManifest
export function validateOutputDir(
  sourceDir: string,
  outDir: string,
  extensionId: string
): { exists: boolean; entries: string[] }
export function prepareOutputDir(sourceDir: string, outDir: string, extensionId: string): void
export function collectPackageFiles(
  sourceDir: string,
  manifest: ExtensionManifest,
  outDir: string
): string[]
export function copyPackageFiles(
  sourceDir: string,
  outDir: string,
  relPaths: readonly string[]
): void
