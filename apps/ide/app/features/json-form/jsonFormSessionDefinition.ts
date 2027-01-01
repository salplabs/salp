import type {
  EditorActionAdapter,
  EditorSessionFactoryContext,
  EditorSessionSetup,
  SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { createRuntimeLocalActionGroups } from '~/workbench/editor/localActionSources'
import { createJsonFormActionGroups } from './jsonFormActions'
import {
  jsonFormViewState,
  writeJsonFormViewState,
  type JsonFormViewState
} from './jsonFormViewState'
import type { IdeJsonFormTab } from './jsonFormContracts'

function createJsonFormSession(
  context: EditorSessionFactoryContext<IdeJsonFormTab>
): EditorSessionSetup {
  const { sourceResource, services } = createSessionTools(context)
  const source = sourceResource(context.tab.path)
  return { resources: [source], context: { listFiles: services.listFiles } }
}

export const jsonFormActionAdapter: EditorActionAdapter<JsonFormViewState> = {
  getState: viewState => jsonFormViewState(viewState),
  writeState: (viewState, state) =>
    writeJsonFormViewState(viewState, jsonFormViewState({ jsonForm: state })),
  createSettingsGroups: () => createJsonFormActionGroups({}),
  createGroups: context => [
    ...createJsonFormActionGroups(context.pane?.()?.capabilities?.jsonForm ?? {}),
    ...createRuntimeLocalActionGroups(context)
  ]
}

/** The Visual Editor: a schema-driven form over any JSON document. */
export const jsonFormSessionDefinition: SessionDefinition<IdeJsonFormTab> = {
  kind: 'json-form',
  createViewState: () => ({}),
  createSession: createJsonFormSession,
  actionAdapter: jsonFormActionAdapter
}
