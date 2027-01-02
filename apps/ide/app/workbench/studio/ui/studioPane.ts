import { createMemo, untrack } from '@solidjs/signals'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { SessionPane } from '~/workbench/editor/paneInput'
import { rememberEditorPanels } from '~/workbench/editorPanels/editorPanelLayoutCache'

/**
 * The part of the model that all studios share. The component follows what `read` returns. A change
 * of handlers (`on*`) or of the `quiet` values alone does not reach it. Call it while the pane is
 * created: `open` runs in an effect, where a hidden studio must not create memos.
 */
export function studioPane<Tab extends EditorTab, Props extends object>(
  { session, context, isCurrentNow, updateViewState, connect }: SessionPane<Tab>,
  read: () => Props,
  quiet: readonly (keyof Props)[] = []
) {
  const visibleKeys = (props: Props) =>
    (Object.keys(props) as (keyof Props & string)[]).filter(
      name => !name.startsWith('on') && !quiet.includes(name)
    )
  const latest = createMemo(read)
  const props = createMemo<Props>(latest, {
    equals(before, next) {
      const keys = visibleKeys(before)
      const nextKeys = visibleKeys(next)
      return (
        keys.length === nextKeys.length &&
        keys.every((key, index) => key === nextKeys[index] && Object.is(before[key], next[key]))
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
