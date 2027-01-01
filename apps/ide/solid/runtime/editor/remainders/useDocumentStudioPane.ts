import { untrack } from '@solidjs/signals'
import { useIdePrefs } from '../../../../app/composables/useIdePrefs'
import type { DocumentResource } from '../../../../app/workbench/resources/editorResources'
import type { DocumentStudioModel } from '../../../features/studio/documentStudio'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import { useStudioPane } from '../studioPane'

type DocumentStudioPaneOptions = {
  /**
   * Props that don't update the pane when only they change, such as toolbar state. Event handlers
   * (`on*`) are always ignored.
   */
  ignorePresentationKeys?: readonly string[]
}

/** The pane of a studio that edits one document. */
export function useDocumentStudioPane(
  input: PaneAdapterInput,
  kinds: readonly string[],
  renderer: string,
  options?: DocumentStudioPaneOptions
) {
  // `class` is only styling.
  const ignored = new Set(['class', ...(options?.ignorePresentationKeys ?? [])])
  const presentation = (props: Record<string, unknown>) =>
    Object.entries(props).filter(([key]) => !key.startsWith('on') && !ignored.has(key))
  const { previewLocale } = useIdePrefs()
  return useStudioPane(
    input,
    renderer,
    session => !!input.context() && kinds.includes(session.tab.kind),
    (session, pane): DocumentStudioModel<Record<string, unknown>> => ({
      kind: session.tab.kind,
      props: pane.props<Record<string, unknown>>(
        () => {
          const incoming = input.props()
          return { ...incoming, readonly: incoming.readonly ?? input.context()?.readonly }
        },
        (a, b) => {
          const previous = presentation(a)
          const next = presentation(b)
          return (
            previous.length === next.length &&
            previous.every(
              ([key, value], index) =>
                key === next[index]?.[0] && Object.is(value, next[index]?.[1])
            )
          )
        }
      ),
      callbacks: pane.callbacks,
      locale: previewLocale,
      commands: {
        ...pane.commands,
        document: () =>
          session.resources.find(resource => resource.kind === 'document') as
            | DocumentResource<unknown>
            | undefined,
        viewState: () => session.snapshotViewState?.() ?? session.viewState,
        codeOptions: () => untrack(pane.commands.codeOptions)
      }
    })
  )
}
