import { createMemo, untrack } from '@solidjs/signals'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { SessionPane } from '~/workbench/editor/paneInput'
import { rememberEditorPanels } from '~/workbench/panels/editorPanelLayoutCache'

/**
 * The part of the model that all studios share. The component follows what `read` returns. A change
 * of handlers (`on*`) or of the `quiet` values alone does not reach it. Call it while the pane is
 * created: `open` runs in an effect, where a hidden studio must not create memos.
 */
export function studioPane<Tab extends IdeTab, Props extends object>(
  { session, context, isCurrentNow, updateViewState, connect }: SessionPane<Tab>,
  read: () => Props,
  quiet: readonly (keyof Props)[] = []
) {
  const visible = (props: Props) =>
    (Object.keys(props) as (keyof Props & string)[])
      .filter(name => !name.startsWith('on') && !quiet.includes(name))
      .map(name => [name, props[name]] as const)
  const latest = createMemo(read)
  const props = createMemo<Props>(latest, {
    equals(before, next) {
      const shown = visible(before)
      const changed = visible(next)
      return (
        shown.length === changed.length &&
        shown.every(
          ([name, value], index) =>
            name === changed[index]![0] && Object.is(value, changed[index]![1])
        )
      )
    }
  })
  return {
    props,
    /** Undefined once the pane is closed. */
    callbacks: () => (isCurrentNow() ? untrack(latest) : undefined),
    commands: {
      isCurrent: isCurrentNow,
      viewState: () => session.viewState,
      updateViewState,
      panelMemory: rememberEditorPanels(session),
      codeOptions() {
        const { lspClient, lspUri, fontSize, tabSize, indentSpaces } = context()
        return { lspClient, lspUri, fontSize, tabSize, indentSpaces }
      },
      connect
    }
  }
}
