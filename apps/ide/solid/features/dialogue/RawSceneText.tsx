import { createSignal } from 'solid-js'
import { CollapsibleCard, Textarea } from '@salpland/ui'
import type { DialogueText } from '../../../app/features/dialogue/model'
import { useObservedValue } from '../../utils/useObservedValue'

/** Retain incomplete JSON locally; valid values still use canonical source edits. */
export function RawSceneText(props: {
  value: DialogueText
  sceneKey: string
  readOnly?: boolean
  onChange(value: string): void
}) {
  const [draft, setDraft] = createSignal('', { ownedWrite: true })
  useObservedValue(
    () => ({ key: props.sceneKey, source: JSON.stringify(props.value, null, 2) }),
    ({ source }) => setDraft(source),
    (previous, next) => previous.key === next.key && previous.source === next.source
  )
  return (
    <CollapsibleCard title="Raw text JSON" ariaLabel="Raw text JSON" density="compact">
      <Textarea
        label="Raw text JSON"
        value={draft()}
        rows={8}
        readOnly={props.readOnly}
        class="font-mono"
        onValueChange={value => {
          setDraft(value)
          props.onChange(value)
        }}
      />
    </CollapsibleCard>
  )
}
