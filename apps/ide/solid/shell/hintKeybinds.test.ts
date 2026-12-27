import { afterEach, describe, expect, it } from 'vitest'
import { setKeybindOverride } from '~/utils/actions'
import { createFooterHintApi } from '~/workbench/panels/footerHints'
import { controlHints } from '~/workbench/panels/controls'
import { flowControlGroups } from '~/features/flow/flowControls'
import { FLOW_KEYBINDS } from '~/features/flow/flowCommandCatalog'

describe('keybind-backed controls', () => {
  afterEach(() => setKeybindOverride('demo.swap', null))

  it('renders hints through the current binding of their action', () => {
    const api = createFooterHintApi()
    api.register(() => [
      { id: 'demo.hint', label: 'Swap', keybind: { key: 'x' }, keybindId: 'demo.swap' }
    ])
    expect(api.get()[0]!.keys).toEqual(['X'])
    setKeybindOverride('demo.swap', [{ key: 'y' }])
    expect(api.get()[0]!.keys).toEqual(['Y'])
  })

  it('takes flow keys from the shared catalog so they cannot drift from the actions', () => {
    const api = createFooterHintApi()
    api.register(() => controlHints(flowControlGroups(), 'flow'))
    const search = api.get().find(hint => hint.label === 'Search the library and graph')!
    expect(search.keybind).toEqual(FLOW_KEYBINDS.search)
    expect(search.keys!.length).toBeGreaterThan(0)
  })
})
