/**
 * Files that broke a lint rule when it came. Each list may only get shorter: fix a file, then take it
 * out. `apps/ide/build/solidLint.test.mjs` fails when a file no longer needs its entry.
 */
export default {
  'salp/no-signal-tuple': [
    'apps/ide/app/composables/useBuildSession.test.ts',
    'apps/ide/app/composables/useDirtyWorkspaceGuard.test.ts',
    'apps/ide/app/composables/useIdeFileOpeners.test.ts',
    'apps/ide/app/composables/useIdePreviewServices.test.ts',
    'apps/ide/app/composables/useLanguageService.test.ts',
    'apps/ide/app/composables/useProjectDiagnostics.test.ts',
    'apps/ide/app/composables/useTexturePreviews.test.ts',
    'apps/ide/app/features/batchDocumentClose.test.ts',
    'apps/ide/app/features/documentPersistence.test.ts',
    'apps/ide/app/features/model/animationSoundBinding.test.ts',
    'apps/ide/app/features/model/useModelOutlinerDnd.test.ts',
    'apps/ide/app/features/model/useModelResourceCapture.test.ts',
    'apps/ide/app/features/model/useModelUvEdit.test.ts',
    'apps/ide/app/features/particle/runtime/particleTransport.ts',
    'apps/ide/app/features/standaloneDocumentClose.test.ts',
    'apps/ide/app/features/world/worldResource.ts',
    'apps/ide/app/utils/bedrockFileTypes.ts',
    'apps/ide/app/workbench/agent/modelBatchIntegration.test.ts',
    'apps/ide/app/workbench/editor/editorSessionContext.test.ts',
    'apps/ide/app/workbench/editor/history.test.ts',
    'apps/ide/app/workbench/editor/ideGroups.ts',
    'apps/ide/app/workbench/editor/tabGroups.ts',
    'apps/ide/app/workbench/editor/tabHost.ts',
    'apps/ide/app/workbench/editor/tabState.ts',
    'apps/ide/app/workbench/resources/editorResourceStore.ts',
    'apps/ide/solid/nativeMenu.ownership.test.ts',
    'apps/ide/solid/runtime/editor/paneAdapters.test.ts',
    'apps/ide/solid/runtime/session/state.test.ts',
    'apps/ide/solid/runtime/session/workspace.test.ts'
  ]
}
