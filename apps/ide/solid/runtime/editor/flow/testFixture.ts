import { createSignal } from '@solidjs/signals'
import { createLifetime } from '../../../../app/runtime/owner'
import { whenSettled } from '../../../../app/runtime/settled'
import { afterEach, vi } from 'vitest'
import { createDocumentResource } from '../../../../app/workbench/resources/editorResources'
import type { FlowEditorWorkspaceProps } from '../../../../app/features/flow/runtime/contracts'
import { createFlowNativeModel } from '../../../features/flow/model/model'
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})
export async function flowFixture(options: Partial<FlowEditorWorkspaceProps> = {}) {
  const resources = createLifetime()
  const lifetime = createLifetime()
  const source = resources.run(() =>
    createDocumentResource({
      identity: 'flow-source',
      initialSource: JSON.stringify({
        'minecraft:entity': {
          components: { 'minecraft:health': { value: 10 } },
          component_groups: { angry: {} },
          events: { 'demo:start': {} }
        }
      }),
      parse: async text => JSON.parse(text)
    })
  )
  const layout = resources.run(() =>
    createDocumentResource({
      identity: 'flow-layout',
      initialSource: '{"version":1,"layouts":{}}',
      parse: async text => JSON.parse(text)
    })
  )
  await Promise.all([source.flush(), layout.flush()])
  const state = vi.fn()
  const [readOptions, setOptions] = resources.run(() => createSignal(options))
  const props: FlowEditorWorkspaceProps = {
    ...options,
    documentKey: options.documentKey ?? 'flow-view',
    filePath: options.filePath ?? 'BP/entities/demo.json',
    viewState: {},
    sourceResource: source,
    layoutResource: layout,
    parseJsonc: JSON.parse,
    get readonly() {
      return readOptions().readonly
    },
    get modelValue() {
      return source.read().source
    },
    get layoutValue() {
      return layout.read().source
    },
    onStateChange: state
  }
  let current = true
  const owner = lifetime.run(() => createFlowNativeModel(props, () => current))
  const dispose = () => {
    current = false
    lifetime.dispose()
  }
  cleanups.push(() => {
    dispose()
    resources.dispose()
  })
  await whenSettled()
  await new Promise(resolve => setTimeout(resolve, 0))
  return {
    ...owner,
    source,
    layout,
    props,
    state,
    dispose,
    updateProps: (next: Partial<FlowEditorWorkspaceProps>) =>
      setOptions(previous => ({ ...previous, ...next }))
  }
}
