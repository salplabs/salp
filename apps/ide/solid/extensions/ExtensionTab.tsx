import { createSignal, Errored, Show, untrack } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { Empty } from '@salpland/ui'
import type { TabContribution } from '@salpland/ide-extension-api'
import type { CanonicalFeatureModel } from '../features/studio/canonicalFeature'
import { useCanonicalFeature } from '../features/studio/useCanonicalFeature'

export function ExtensionTab(props: {
  model: CanonicalFeatureModel<{ path: string; render: TabContribution['render'] }>
}) {
  const model = untrack(() => props.model)
  const feature = useCanonicalFeature(model)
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
