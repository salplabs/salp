import type { EditorContexts } from '~/workbench/resources/editorServices'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import type { Component } from 'solid-js'
import { openSourceDocument } from '~/files/documentOpeners'
import type { EditorFileCategory } from '~/files/editorDefaults'
import { editorParts, type EditorDefinition } from '~/workbench/editor/defineEditor'
import type {
  SessionDefinition,
  EditorSessionSetup,
  EditorViewState,
  EditorActionAdapter
} from '~/workbench/editor/editorDefinitions'
import type { EditorPaneRenderContext, EditorPaneEvent } from '~/workbench/editor/editorRegistry'
import type { SourceDocumentTab, EditorTab } from '~/workbench/tabs/editorTabs'
import type { DocumentStudioModel } from './documentStudio'
import { documentStudioPane } from './documentStudioPane'

type DocumentView<
  Tab extends EditorTab,
  Props extends object,
  Setup extends EditorSessionSetup,
  State
> = {
  component: Component<{ model: DocumentStudioModel<Props> }>
  props(
    context: EditorPaneRenderContext<Tab, Setup, EditorViewState, State>,
    emit: (event: EditorPaneEvent<State>) => void
  ): Props
  quiet?: readonly (keyof Props)[]
}

export function documentParts<
  Tab extends EditorTab,
  Props extends object,
  Setup extends EditorSessionSetup,
  State
>(
  session: SessionDefinition<Tab, Setup, EditorViewState, State>,
  view: DocumentView<NoInfer<Tab>, Props, NoInfer<Setup>, NoInfer<State>>
) {
  return editorParts({
    session,
    component: view.component,
    createPane: pane =>
      documentStudioPane(pane, () => view.props(pane.context(), pane.emit), view.quiet)
  })
}

/** A visual editor of one source document. Opening and restoring use the same tab factory. */
export function defineDocumentEditor<
  Tab extends SourceDocumentTab,
  Props extends object,
  Context extends object = never,
  State = null
>(options: {
  kind: Tab['kind']
  paneLifetime?: 'keep' | 'close'
  title: string
  icon: string
  actionId: string
  category: EditorFileCategory
  createTab(input: { path: string; id?: string; title?: string; preview?: boolean }): Tab
  load(): Promise<
    DocumentView<Tab, Props, EditorSessionSetup & { context?: Context }, State | null> & {
      context?(contexts: EditorContexts): Context
      createViewState?: SessionDefinition<Tab>['createViewState']
      actionAdapter?: EditorActionAdapter<State>
    }
  >
}): EditorDefinition<Tab> {
  const { kind, title, icon, actionId, category, createTab } = options
  return {
    kind,
    paneLifetime: options.paneLifetime ?? 'keep',
    keybindings: title,
    tab: { icon, titlePrefix: title, editable: true, restore: createTab },
    categories: [category],
    openers: [
      {
        id: kind,
        actionId,
        label: title,
        icon,
        supports: category.matches,
        readsText: true,
        open: (request, host) =>
          openSourceDocument(
            host,
            request.path,
            `Could not open ${title}`,
            (input, documents) =>
              documents.openSourceEditor(input, document => createTab({ path: document.path })),
            request
          )
      }
    ],
    async load() {
      const view = await options.load()
      return documentParts<Tab, Props, EditorSessionSetup & { context?: Context }, State | null>(
        {
          kind,
          createViewState: view.createViewState ?? (() => ({})),
          actionAdapter: view.actionAdapter ?? emptyActionAdapter,
          createSession: ({ resources, tab }) => ({
            resources: [resources.acquireDocument(tab.path)],
            context: view.context?.(resources.services.contexts)
          })
        },
        view
      )
    }
  }
}
