import { createSignal, Errored, Show, untrack } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { Empty } from '@salplabs/ui'
import type { TabContribution } from '@salplabs/ide-extension-api'
import { ExtensionRoot } from './ExtensionRoot'
import type { DocumentStudioModel } from '~/workbench/studio/ui/documentStudio'
import { useDocumentStudio } from '~/workbench/studio/ui/useDocumentStudio'

export function ExtensionTab(props: {
  model: DocumentStudioModel<{
    path: string
    extensionId: string
    render: TabContribution['render']
  }>
}) {
  const model = untrack(() => props.model)
  const feature = useDocumentStudio(model)
  let root: HTMLElement | undefined
  const [revision, setRevision] = createSignal(1)
  feature.connect({
    focusEditor: () => root?.focus(),
    reload: () => {
      setRevision(value => value + 1)
    }
  })
  return (
    <ExtensionRoot
      id={feature.props.extensionId}
      ref={element => {
        root = element
      }}
      tabindex="-1"
      class="h-full min-h-0 outline-none"
    >
      <Show when={revision()} keyed>
        {_revision => (
          <Errored fallback={() => <Empty title="Extension view failed" />}>
            <Dynamic component={feature.props.render} path={feature.props.path} />
          </Errored>
        )}
      </Show>
    </ExtensionRoot>
  )
}
