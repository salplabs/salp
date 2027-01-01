import type { EditorContexts } from '~/workbench/resources/editorServices'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import type { Component } from 'solid-js'
import { openSourceDocument } from '~/files/documentOpeners'
import type { EditorFileCategory } from '~/files/editorDefaults'
import { editorParts, type EditorDefinition } from '~/workbench/editor/defineEditor'
import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import type { EditorPaneRenderContext, EditorPaneEvent } from '~/workbench/editor/editorRegistry'
import type { IdeSourceDocumentTab, IdeTab } from '~/workbench/tabs/ideTabs'
import type { DocumentStudioModel } from './documentStudio'
import { documentStudioPane } from './documentStudioPane'

type DocumentView<Tab extends IdeTab, Props extends object> = {
  component: Component<{ model: DocumentStudioModel<Props> }>
  props(context: EditorPaneRenderContext<Tab>, emit: (event: EditorPaneEvent) => void): Props
  quiet?: readonly (keyof Props)[]
}

export function documentParts<Tab extends IdeTab, Props extends object>(
  session: SessionDefinition<Tab>,
  view: DocumentView<NoInfer<Tab>, Props>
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
  Tab extends IdeSourceDocumentTab,
  Props extends object
>(options: {
  kind: Tab['kind']
  paneLifetime?: 'keep' | 'close'
  title: string
  icon: string
  actionId: string
  category: EditorFileCategory
  createTab(input: { path: string; id?: string; title?: string; preview?: boolean }): Tab
  load(): Promise<
    DocumentView<Tab, Props> & {
      context?(contexts: EditorContexts): unknown
      createViewState?: SessionDefinition<Tab>['createViewState']
      actionAdapter?: SessionDefinition<Tab>['actionAdapter']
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
      return documentParts<Tab, Props>(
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
