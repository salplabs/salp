import type { PaneContent, SessionPane } from '~/workbench/editor/paneInput'
import type { FileOpenerDefinition } from '~/files/fileOpeners'
import type { EditorResourceHandle } from '~/workbench/resources/editorResourceStore'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { waitForText } from '~/workbench/codeEditor/waitForText'
import type { EditorServices } from '~/workbench/resources/editorServices'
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

export type DocumentModel = {
  source: DocumentResource
  readonly(): boolean
  openSource(): void
}

type Setup<Context extends object> = {
  resources: [EditorResourceHandle<DocumentResource>]
  context: Context | undefined
}

export type DocumentPane<
  Tab extends SourceDocumentTab,
  Context extends object,
  State
> = SessionPane<Tab, Setup<Context>, EditorViewState, State | null>

/** A component can edit the shared document directly or build a studio with its own commands. */
export function defineDocumentEditor<
  Tab extends SourceDocumentTab,
  Model extends object = DocumentModel,
  Context extends object = never,
  State = null
>(options: {
  tab: {
    kind: Tab['kind']
    title: string
    (input: { path: string; id?: string; title?: string; preview?: boolean }): Tab
  }
  title?: string
  icon: string
  actionId?: string
  sourceAction?: FileOpenerDefinition['sourceAction']
  openError?: string
  category: EditorFileCategory
  additionalCategories?: readonly EditorFileCategory[]
  load(): Promise<
    | Component<{ model: DocumentModel }>
    | {
        component: Component<{ model: Model }>
        createPane(pane: DocumentPane<Tab, Context, State>): PaneContent<Model>
        context?(services: EditorServices): Context
        createViewState?: SessionDefinition<Tab>['createViewState']
        actionAdapter?: EditorActionAdapter<State>
      }
  >
}): EditorDefinition<Tab> {
  const { tab, title = tab.title, icon, category } = options
  const { kind } = tab
  return {
    kind,
    paneLifetime: 'keep',
    keybindings: title,
    tab: { icon, titlePrefix: tab.title, editable: true, restore: tab },
    categories: [...(options.additionalCategories ?? []), category],
    openers: [
      {
        id: kind,
        actionId: options.actionId ?? `explorer.${kind}`,
        sourceAction: options.sourceAction,
        label: title,
        icon,
        supports: category.matches,
        readsText: true,
        open: (request, host) =>
          openSourceDocument(
            host,
            request.path,
            options.openError ?? `Could not open ${title}`,
            (input, documents) =>
              documents.openSourceEditor(input, document => tab({ path: document.path })),
            request
          )
      }
    ],
    async load() {
      const view = await options.load()
      const custom = typeof view === 'function' ? undefined : view
      const session: SessionDefinition<Tab, Setup<Context>, EditorViewState, State | null> = {
        kind,
        createViewState: custom?.createViewState ?? (() => ({})),
        actionAdapter: custom?.actionAdapter ?? emptyActionAdapter,
        createSession: ({ resources, tab }) => ({
          context: custom?.context?.(resources.services),
          resources: [resources.acquireDocument(tab.path)]
        })
      }
      if (typeof view !== 'function')
        return editorParts({ session, component: view.component, createPane: view.createPane })
      return editorParts({
        session,
        component: view,
        createPane(pane) {
          const source = pane.session.resources[0]!
          return {
            isReady: () => waitForText(source, pane.key) ?? true,
            open() {
              pane.connect({
                undo: () => source.undo(),
                redo: () => source.redo(),
                canUndo: () => source.history.canUndo,
                canRedo: () => source.history.canRedo
              })
              return {
                source,
                readonly: () => pane.context().readonly,
                openSource: () => pane.emit({ type: 'open-source', path: source.path })
              }
            }
          }
        }
      })
    }
  }
}
