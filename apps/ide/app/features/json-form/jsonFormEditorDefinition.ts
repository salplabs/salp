import { onCleanup } from '@solidjs/signals'
import type {
  EditorActionAdapter,
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import type { EditorPaneDefinition, SourcePosition } from '~/workbench/editor/editorRegistry'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { createRuntimeLocalActionGroups } from '~/workbench/editor/localActionSources'
import { createJsonFormActionGroups } from './jsonFormActions'
import { documentResourceFor } from '~/workbench/editor/editorBindings'
import {
  jsonFormViewState,
  writeJsonFormViewState,
  type JsonFormViewState
} from './jsonFormViewState'
import { createJsonFormTab } from './jsonFormContracts'
import { KeptPane, type JsonFormSession } from './keptPane'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

function createJsonFormSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'json-form')
    throw new Error('Visual Editor session factory received another tab kind.')
  const { sourceResource } = createSessionTools(context)
  const kept = new KeptPane()
  onCleanup(() => kept.dispose())
  // The form reads the text itself.
  const source = sourceResource(context.tab.path, 'json', { readsTextOnly: true })
  const { listFiles } = context.services
  return { resources: [source], context: { kept, listFiles } satisfies JsonFormSession }
}

export const jsonFormActionAdapter: EditorActionAdapter<JsonFormViewState> = {
  getState: viewState => jsonFormViewState(viewState),
  writeState: (viewState, state) =>
    writeJsonFormViewState(viewState, jsonFormViewState({ jsonForm: state })),
  createSettingsGroups: () => createJsonFormActionGroups({}),
  createGroups: context => [
    ...createJsonFormActionGroups(context.pane?.capabilities?.jsonForm ?? {}),
    ...createRuntimeLocalActionGroups(context)
  ]
}

/** The Visual Editor: a schema-driven form over any JSON document. */
export const jsonFormEditorDefinition: EditorPaneDefinition = {
  type: 'json-form',
  recovery: {
    restoreTab: stored => {
      const input = recoveryTabInput(stored)
      return input && typeof stored.documentId === 'string'
        ? createJsonFormTab({ ...input, documentId: stored.documentId })
        : null
    }
  },
  createViewState: () => ({}),
  createSession: createJsonFormSession,
  actionAdapter: jsonFormActionAdapter as EditorActionAdapter<unknown>,
  getProps: context => {
    const tab = context.tab.kind === 'json-form' ? context.tab : null
    return {
      documentKey: tab?.id ?? '',
      viewState: context.viewState,
      sourceResource: documentResourceFor(context),
      readonly: context.readonly,
      lspConnection: context.lspConnection,
      lspClient: context.lspClient,
      lspUri: context.lspUri,
      filePath: tab?.path ?? '',
      onOpenSource: tab?.path
        ? (position?: SourcePosition) =>
            context.actions.emit({ type: 'open-source', path: tab.path, position })
        : undefined,
      onOpenFile: (path: string) => context.actions.emit({ type: 'open-path', path }),
      onStateChange: (state: unknown) => context.actions.emit({ type: 'state-change', state })
    }
  }
}
