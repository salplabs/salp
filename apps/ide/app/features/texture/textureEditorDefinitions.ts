import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import type { TextureEditorContext, TextureSetupPayload } from './textureContracts'
import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import { createTextureSession } from './textureSession'
import { textureActionAdapter } from './textureActionAdapter'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import { textureRecovery } from './textureRecovery'

export const textureEditorDefinitions: EditorPaneDefinition[] = [
  {
    type: 'image',
    recovery: textureRecovery,
    createViewState: () => ({
      textureView: { tool: 'pencil' }
    }),
    createSession: createTextureSession,
    actionAdapter: textureActionAdapter as unknown as EditorActionAdapter<unknown>,
    getProps: context => {
      const tab = context.tab.kind === 'image' ? context.tab : null
      const editContext = editorSessionContext<TextureEditorContext>(context.session)
      if (!tab || !editContext) {
        return { path: tab?.path ?? '', objectUrl: tab?.objectUrl ?? '' }
      }
      return {
        path: tab.path,
        context: editContext,
        viewState: context.viewState,
        objectUrl: tab.objectUrl,
        class: 'h-full min-h-0',
        onTextureUpdated: (payload: { path: string; objectUrl: string }) =>
          editContext.actions?.updatePreview(payload),
        onTextureSetup: (payload: TextureSetupPayload) =>
          editContext.actions?.requestSetup({ ...payload, path: tab.path }),
        onStateChange: (state: unknown) => context.actions.emit({ type: 'state-change', state }),
        onOpenPath: (path: string) =>
          context.actions.emit({ type: 'open-path', path, preview: false }),
        footerHints: context.actions.footerHints,
        lspConnection: context.lspConnection,
        lspWorkspace: context.lspWorkspace
      }
    }
  }
]
