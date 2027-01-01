/**
 * Files that broke a lint rule when it came. Each list may only get shorter: fix a file, then take it
 * out. `apps/ide/build/lint.test.mjs` fails when a file no longer needs its entry.
 */
export default {
  'salp/no-signal-tuple': [
    'apps/ide/app/files/useIdeFileOpeners.test.ts',
    'apps/ide/app/files/useIdePreviewServices.test.ts',
    'apps/ide/app/language/useProjectDiagnostics.test.ts',
    'apps/ide/app/files/useTexturePreviews.test.ts',
    'apps/ide/app/features/model/animationSoundBinding.test.ts',
    'apps/ide/app/features/model/useModelOutlinerDnd.test.ts',
    'apps/ide/app/features/model/useModelResourceCapture.test.ts',
    'apps/ide/app/features/model/useModelUvEdit.test.ts',
    'apps/ide/app/features/particle/runtime/particleTransport.ts',
    'apps/ide/app/features/world/worldResource.ts',
    'apps/ide/app/files/bedrockFileTypes.ts',
    'apps/ide/app/workbench/agent/tools/modelBatchIntegration.test.ts',
    'apps/ide/app/workbench/editor/editorSessionContext.test.ts',
    'apps/ide/app/workbench/editor/history.test.ts',
    'apps/ide/app/workbench/editor/tabHost.ts',
    'apps/ide/app/workbench/resources/editorResourceStore.ts',
    'apps/ide/app/shell/menus/nativeMenu.ownership.test.ts',
    'apps/ide/app/session/workbench/state.test.ts'
  ]
}
