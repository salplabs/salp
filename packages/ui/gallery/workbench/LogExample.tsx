import { createSignal, For } from 'solid-js'
import { Button, Card, LogViewport, ToggleButton } from '@salpland/ui'
/** This example has no IDE/session owner; extensions can compose the same public viewport. */
export function LogExample() {
  const [lines, setLines] = createSignal(['Build ready.', 'Waiting for source changes…'])
  const [follow, setFollow] = createSignal(true)
  const [pinned, setPinned] = createSignal(true)
  const append = () =>
    setLines(previous => [
      ...previous,
      `Event ${previous.length + 1}: streamed output remains readable.`
    ])
  return (
    <Card
      title="Streaming log"
      description="New text follows while you are near the bottom. Scroll up to keep your place."
    >
      <div class="flex flex-wrap items-center gap-2">
        <Button size="sm" icon="plus" onClick={append}>
          Append event
        </Button>
        <ToggleButton
          size="sm"
          pressed={follow()}
          onPressedChange={setFollow}
          icon="arrow-down-to-line"
        >
          Follow
        </ToggleButton>
        <span class="text-xs text-[var(--salp-text-muted)]">
          {pinned() ? 'At latest output' : 'Reading earlier output'}
        </span>
      </div>
      <LogViewport
        ariaLabel="Example streaming log"
        follow={follow()}
        onPinnedChange={setPinned}
        class="mt-3 h-32 rounded-md bg-[var(--salp-surface-raised)] p-2 font-mono text-xs leading-5"
      >
        <For each={lines()}>{line => <div>{line}</div>}</For>
      </LogViewport>
    </Card>
  )
}
