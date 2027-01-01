import { createMemo, Show } from 'solid-js'
import { Button, Popover } from '@salplabs/ui'
import { BUILD_ACTION } from '../../../app/features/json-form/jsonFormActions'
import type { JsonPane } from '../../../app/features/json-form/jsonPane'
import { CombinedFiles } from './CombinedFiles'
import { DebugMessages, LeaveOut } from './BuildSwitches'
import { ExtensionStatements } from './ExtensionStatements'

/** The button that is on the page: at the bottom of a phone, or else in the bar of the tab. */
const buttonOf = (editor: HTMLElement) =>
  editor.querySelector<HTMLElement>('[data-build-settings]') ??
  editor
    .closest('[data-salp-editor-group]')
    ?.querySelector<HTMLElement>(`[data-editor-action="${BUILD_ACTION}"]`) ??
  editor

/** What a build does with the file. All of it is in the comment at the top of the file. */
export function BuildSettings(props: { pane: JsonPane; editor: HTMLElement }) {
  const { pane } = props
  const button = createMemo<HTMLElement>(last =>
    pane.isBuildOpen.value || !last ? buttonOf(props.editor) : last
  )
  /** The popover gives the focus back first, or it would take it from the next editor. */
  let next: (() => void) | undefined
  const leaveFor = (open: () => void) => {
    next = open
    pane.isBuildOpen.set(false)
  }
  const error = () => pane.transformers.state.value?.comment?.error
  const editText = () => leaveFor(() => pane.openBuildSource())
  return (
    <Popover
      open={pane.isBuildOpen.value}
      onOpenChange={open => pane.isBuildOpen.set(open)}
      onAfterClose={() => {
        next?.()
        next = undefined
      }}
      anchor={button()}
      returnFocus={button}
      placement={pane.isPhone.value ? 'top-end' : 'bottom-start'}
      title="When this file is built"
      // The body scrolls, which would cut off the hover and focus of buttons at its edges.
      class="w-96 [&>.salp-popover-body]:-m-2 [&>.salp-popover-body]:p-2"
    >
      <Show
        when={!error()}
        fallback={
          <div class="flex flex-col items-start gap-3">
            <p role="alert" class="text-xs text-[var(--salp-danger)]">
              {`The comment at the top of this file can't be read: ${error()}`}
            </p>
            <Button size="sm" icon="file-code" onClick={editText}>
              Fix it as text
            </Button>
          </div>
        }
      >
        <div class="flex flex-col gap-4">
          <CombinedFiles pane={pane} onOpenFile={path => leaveFor(() => pane.openFile(path))} />
          <LeaveOut pane={pane} />
          <DebugMessages pane={pane} />
          <ExtensionStatements pane={pane} />
          <div class="flex items-center gap-2 text-2xs text-[var(--salp-text-muted)]">
            <span class="min-w-0 flex-1">Saved as transformers at the top of the file.</span>
            <Button size="xs" variant="ghost" class="-me-2" onClick={editText}>
              Edit as text
            </Button>
          </div>
        </div>
      </Show>
    </Popover>
  )
}
