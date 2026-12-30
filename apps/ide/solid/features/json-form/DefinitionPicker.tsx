import { createMemo, createSignal } from 'solid-js'
import { CommandPalette } from '@salpland/ui'
import type { DefinitionChoice, JsonPane } from '../../../app/features/json-form/jsonPane'

/** Several places where a value is defined. It goes away with the question that it answers. */
export function DefinitionPicker(props: { pane: JsonPane }) {
  const [query, setQuery] = createSignal('')
  const [open, setOpen] = createSignal(true)
  const items = createMemo(() => {
    const needle = query().trim().toLowerCase()
    return props.pane.definitions.value
      .map(({ label, description }, index) => ({
        id: String(index),
        label,
        description,
        icon: 'file'
      }))
      .filter(({ label, description = '' }) =>
        `${label} ${description}`.toLowerCase().includes(needle)
      )
  })
  let chosen: DefinitionChoice | undefined
  return (
    <CommandPalette
      open={open()}
      onOpenChange={setOpen}
      title="Go to definition"
      placeholder="Filter definitions"
      query={query()}
      onQueryChange={setQuery}
      items={items()}
      onSelect={id => {
        chosen = props.pane.definitions.now[Number(id)]
      }}
      onAfterClose={() => {
        if (chosen) chosen.open()
        else props.pane.closeDefinitions()
      }}
    />
  )
}
