/** Shell access to the static feature catalog installed by the app bootstrap. */
import type { IdeActionGroup } from '~/utils/actions'
import type { EditorDefinitionRegistry } from './editorDefinitions'
import { ideContributions, type AppIdeContributions } from './ideCompositionStore'

export * from './ideCompositionStore'

/** Static command metadata does not construct sessions or resources. */
export function ideActionMetadata(
  contributions: AppIdeContributions = ideContributions()
): IdeActionGroup[] {
  return contributions
    .listFeatures()
    .flatMap(
      feature =>
        feature.actionMetadata?.() ??
        feature.editors?.flatMap(
          definition => definition.actionAdapter.createSettingsGroups?.() ?? []
        ) ??
        []
    )
}

/** Project hosts share catalog definitions; closure drains only their own resources. */
export function configureIdeFeatureEditors(host: {
  configureRegistry(registry: EditorDefinitionRegistry): void
  clear(): Promise<void>
}): { close(): Promise<void> } {
  host.configureRegistry(ideContributions())
  let closing: Promise<void> | undefined
  return { close: () => (closing ??= Promise.resolve().then(() => host.clear())) }
}
