import { createSignal, Errored, Show, untrack } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { Empty } from '@salplabs/ui'
import type { TabContribution } from '@salplabs/ide-extension-api'
import type { DocumentStudioModel } from '~/workbench/studio/ui/documentStudio'
import { useDocumentStudio } from '~/workbench/studio/ui/useDocumentStudio'

export function ExtensionTab(props: {
  model: DocumentStudioModel<{ path: string; render: TabContribution['render'] }>
}) {
  const model = untrack(() => props.model)
  const feature = useDocumentStudio(model)
  let root: HTMLDivElement | undefined
  const [revision, setRevision] = createSignal(1)
  feature.connect({
    focusEditor: () => root?.focus(),
    reload: () => {
      setRevision(value => value + 1)
    }
  })
  return (
    <div ref={root} tabindex="-1" class="h-full min-h-0 outline-none">
      <Show when={revision()} keyed>
        {_revision => (
          <Errored fallback={() => <Empty title="Extension view failed" />}>
            <Dynamic component={feature.props.render} path={feature.props.path} />
          </Errored>
        )}
      </Show>
    </div>
  )
}
