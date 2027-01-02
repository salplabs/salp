import type { ExtensionManifest } from './files.d.mts'

export type SharedModulesSpec = {
  apiVersion: number
  modules: Record<string, string[]>
}

export type BuildExtensionOptions = {
  sourceDir: string
  outDir: string
}

export type BuildExtensionResult = {
  outDir: string
  manifest: ExtensionManifest
  copiedFiles: string[]
  extensionJsPath: string | null
  extensionJsBytes: number
  stylesBytes: number
  iconCount: number
}

export function loadSharedModules(): SharedModulesSpec
export function assertNoImports(code: string, label?: string): void
export function buildExtension(options: BuildExtensionOptions): Promise<BuildExtensionResult>
