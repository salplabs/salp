/** Installed app catalog. Its lifetime is independent of project/editor sessions. */
import type { IdeFeatureCatalog, IdeFeatureRegistration } from './ideFeatureCatalog'

export type { IdeFeatureRegistration }
export type AppIdeContributions = IdeFeatureCatalog
export type IdeComposition = { contributions: IdeFeatureCatalog; dispose(): void }

let current: IdeComposition | null = null

export function installIdeComposition(create: () => IdeComposition): IdeComposition {
  const next = create()
  const previous = current
  current = next
  previous?.dispose()
  return next
}

export function ideContributions(): IdeFeatureCatalog {
  if (!current) throw new Error('IDE composition is not installed.')
  return current.contributions
}

export function listIdeFileOpeners() {
  return ideContributions().listFileOpeners()
}
export function listIdeEditorDefinitions() {
  return ideContributions().listEditors()
}
