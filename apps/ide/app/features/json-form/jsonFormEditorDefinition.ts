import type {
  EditorActionAdapter,
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { createRuntimeLocalActionGroups } from '~/workbench/editor/localActionSources'
import { createJsonFormActionGroups } from './jsonFormActions'
import { JSON_FORM_PANELS } from './jsonFormPanels'
import { documentResourceFor } from '~/workbench/editor/editorBindings'
import {
  jsonFormViewState,
  writeJsonFormViewState,
  type JsonFormViewState
} from './jsonFormViewState'
import { createJsonFormTab } from './jsonFormContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

function createJsonFormSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'json-form')
    throw new Error('Visual Editor session factory received another tab kind.')
  const { sourceResource, parseJson } = createSessionTools(context)
  return { resources: [sourceResource(context.tab.path, 'json', parseJson)] }
}

export const jsonFormActionAdapter: EditorActionAdapter<JsonFormViewState> = {
  getState: viewState => jsonFormViewState(viewState),
  writeState: (viewState, state) =>
    writeJsonFormViewState(viewState, jsonFormViewState({ jsonForm: state })),
  createSettingsGroups: () => createJsonFormActionGroups({}),
  createGroups: (context, state) => [
    ...createJsonFormActionGroups(context.pane?.capabilities?.jsonForm ?? {}),
    JSON_FORM_PANELS.actionGroup(state.panels, context.pane),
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
      modelValue: documentResourceFor(context)?.source.value ?? '',
      readonly: context.readonly,
      lspConnection: context.lspConnection,
      lspWorkspace: context.lspWorkspace,
      lspUri: context.lspUri,
      filePath: tab?.path ?? '',
      onOpenSource: tab?.path
        ? () => context.actions.emit({ type: 'open-source', path: tab.path })
        : undefined,
      onStateChange: (state: unknown) => context.actions.emit({ type: 'state-change', state })
    }
  }
}
