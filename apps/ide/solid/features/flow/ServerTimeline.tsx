import { createMemo, createSignal, onSettled, Show } from 'solid-js'
import {
  PanelHeading,
  OutlineNav,
  TimelineSurface,
  StringListEditor,
  InspectorSection,
  Button,
  Icon,
  Input,
  Select,
  Textarea,
  ToolbarButton
} from '@salpland/ui'
import { childPointer, jsoncNodeValue } from '@salpland/json-source'
import { editServerTimeline, readServerTimeline, type TimedChange } from '@salpland/editor-model'
import type { ControllerFlowModel } from './ControllerFlow'

export function ServerTimeline(props: {
  model: ControllerFlowModel
  text: string
  ids: string[]
  current: string | null
  choose: (name: string | null) => void
  apply: (next: string | null) => boolean
}) {
  const track = createMemo(() =>
    props.current ? readServerTimeline(props.text, props.current) : null
  )
  const stamps = createMemo(() => Object.keys(track() ?? {}).sort((a, b) => Number(a) - Number(b)))
  const duration = createMemo(() => {
    const length = jsoncNodeValue(
      props.text,
      childPointer('/animations', props.current ?? '') + '/animation_length'
    )
    return Math.max(typeof length === 'number' ? length : 0, Number(stamps().at(-1) ?? 0), 0.1)
  })
  const [notice, setNotice] = createSignal<string | null>(() => (props.text, null))
  const [pick, setPick] = createSignal<string | null>(() => (props.current, null))
  const [adding, setAdding] = createSignal(() => (props.current, false))
  const selected = createMemo(() =>
    adding() ? null : pick() !== null && stamps().includes(pick()!) ? pick() : (stamps()[0] ?? null)
  )
  const lines = (stamp: string) => [track()?.[stamp] ?? ''].flat()
  const [insertion, setInsertion] = createSignal<number | null>(() => (props.current, null))
  const [time, setTime] = createSignal(
    () =>
      selected() ??
      (insertion() !== null ? String(insertion()) : null) ??
      (stamps().length ? String(Number(stamps().at(-1)) + 1) : '0')
  )
  const [draft, setDraft] = createSignal<string | null>(() => (props.text, selected(), null))
  const [zoom, setZoom] = createSignal(1)
  const [cursor, seek] = createSignal(() => Number(selected() ?? 0))
  const choose = (stamp: string | null, at: number | null = null) => {
    setInsertion(at)
    if (stamp !== null || at !== null) seek(Number(stamp ?? at))
    setNotice(null)
    setAdding(stamp === null)
    setPick(stamp)
    setDraft(null)
  }
  let root!: HTMLDivElement
  onSettled(() => {
    const model = props.model
    model.focus = () => root.focus()
    return () => {
      model.focus = undefined
    }
  })
  function edit(change: TimedChange<string | string[]>) {
    if (!props.current || props.model.readonly) return false
    const next = editServerTimeline(props.text, props.current, change)
    if (!next) {
      setNotice('Use a unique, non-negative time in seconds.')
      return false
    }
    if (!props.apply(next)) {
      setNotice('The animation changed. Try again.')
      return false
    }
    setNotice(null)
    return true
  }
  function move() {
    const from = selected()
    if (from === null || from === time()) return
    if (edit({ kind: 'edit', from, time: time().trim() })) choose(time().trim())
    else setTime(from)
  }
  function commit(from: string, items: string[]) {
    if (!items.length) {
      remove(from)
      return
    }
    edit({
      kind: 'edit',
      from,
      time: from,
      value: items.length === 1 && !Array.isArray(track()?.[from]) ? items[0]! : items
    })
  }
  function remove(from: string) {
    const at = stamps().indexOf(from)
    const next = stamps()[at + 1] ?? stamps()[at - 1] ?? null
    if (edit({ kind: 'remove', from })) choose(next)
  }
  function add() {
    const items = (draft() ?? '').split('\n').filter(line => line.trim())
    if (!items.length) return
    if (edit({ kind: 'add', time: time().trim(), value: items.length === 1 ? items[0]! : items }))
      choose(time().trim())
  }
  return (
    <div
      ref={root}
      tabindex={-1}
      class="@container flex h-full min-h-0 flex-col bg-[var(--salp-surface)] text-xs text-[var(--salp-text)]"
    >
      <div class="flex items-center gap-2 border-b border-[var(--salp-border)] px-3 py-2">
        <Icon name="film" size="sm" />
        <span class="hidden font-medium @lg:inline">Server animation</span>
        <Select
          ariaLabel="Server animation"
          size="xs"
          class="min-w-0 max-w-96 flex-auto"
          options={props.ids.map(value => ({ value, label: value }))}
          value={props.current}
          onValueChange={props.choose}
        />
        <span class="ms-auto" />
        <ToolbarButton
          label="Text editor"
          size="xs"
          icon="file-code"
          onClick={() => props.model.openSource()}
        />
      </div>
      <Show
        when={track()}
        fallback={
          <p role="status" class="p-4">
            Choose an animation with a valid timeline. Each time must have a command, event or list
            of strings.
          </p>
        }
      >
        <div class="flex h-26 shrink-0 border-b border-[var(--salp-border)]">
          <TimelineSurface
            title="Timeline"
            duration={duration()}
            currentTime={cursor()}
            groups={[]}
            zoom={zoom()}
            onZoom={setZoom}
            tracks={[
              {
                id: 'events',
                label: 'Events',
                selectable: false,
                markers: stamps().map(id => ({
                  id,
                  time: Number(id),
                  label: 'Go to ' + id + ' seconds',
                  selected: selected() === id,
                  shape: 'diamond',
                  color: selected() === id ? 'primary' : 'neutral'
                }))
              }
            ]}
            onSeek={position => {
              const stamp = stamps().find(key => Number(key) === position)
              if (stamp !== undefined && !adding()) choose(stamp)
              else seek(position)
            }}
            onSelectMarker={({ markerId }) => choose(markerId)}
            onMoveMarker={({ markerId, to }) => {
              if (edit({ kind: 'edit', from: markerId, time: String(to) })) choose(String(to))
            }}
            onAddMarker={({ time }) => {
              if (!props.model.readonly) choose(null, time)
            }}
            onSelectTrack={() => {}}
            onToggleGroup={() => {}}
            onScrubStart={() => {}}
            onScrubEnd={() => {}}
          />
        </div>
        <div class="grid min-h-0 flex-1 grid-rows-[minmax(7rem,32%)_1fr] @2xl:grid-cols-[minmax(15rem,34%)_1fr] @2xl:grid-rows-1">
          <div class="flex min-h-0 min-w-0 flex-col border-b border-[var(--salp-border)] @2xl:border-r @2xl:border-b-0">
            <PanelHeading
              title={'Events (' + stamps().length + ')'}
              actions={
                <Button
                  label="Add event"
                  icon="plus"
                  size="xs"
                  variant="soft"
                  disabled={props.model.readonly}
                  onClick={() => choose(null)}
                />
              }
            />
            <OutlineNav
              ariaLabel="Animation events"
              class="min-h-0 overflow-y-auto"
              value={selected()}
              onValueChange={choose}
              groups={[
                {
                  id: 'events',
                  items: stamps().map(id => ({
                    id,
                    label: lines(id)[0] || 'Empty event',
                    leading: (
                      <span class="w-14 shrink-0 font-mono text-2xs tabular-nums">{id} s</span>
                    ),
                    count: lines(id).length > 1 ? '+' + (lines(id).length - 1) : undefined
                  }))
                }
              ]}
            />
          </div>
          <div class="min-h-0 min-w-0 overflow-y-auto p-4 @2xl:p-6">
            <fieldset disabled={props.model.readonly} class="mx-auto flex max-w-2xl flex-col gap-4">
              <div class="flex items-center gap-2">
                <span class="text-sm font-medium">
                  {selected() === null ? 'New event' : 'Event'}
                </span>
                <Input
                  ariaLabel={selected() === null ? 'New event time' : 'Time at ' + selected()}
                  class="w-24 font-mono"
                  size="xs"
                  value={time()}
                  onValueChange={setTime}
                  inputProps={{ onBlur: move }}
                />
                <span class="text-[var(--salp-text-muted)]">seconds</span>
                <span class="flex-1" />
                <Show when={selected()}>
                  {stamp => (
                    <ToolbarButton
                      label={'Remove events at ' + stamp()}
                      tooltip="Remove event"
                      icon="trash-2"
                      size="xs"
                      onClick={() => remove(stamp())}
                    />
                  )}
                </Show>
              </div>
              <Show when={notice()}>
                {message => (
                  <p role="status" class="text-[var(--salp-warning)]">
                    {message()}
                  </p>
                )}
              </Show>
              <Show
                when={selected()}
                keyed
                fallback={
                  <Textarea
                    label="Commands and events"
                    description="One per line, in execution order"
                    size="xs"
                    rows={4}
                    value={draft() ?? ''}
                    onValueChange={setDraft}
                  />
                }
              >
                {stamp => (
                  <InspectorSection class="-mx-3" label="Commands and events" density="dense">
                    <StringListEditor
                      itemLabel="Command or event"
                      addLabel="Add command or event"
                      value={lines(stamp)}
                      readOnly={props.model.readonly}
                      monospace
                      onValueChange={items => commit(stamp, items)}
                    />
                  </InspectorSection>
                )}
              </Show>
              <Show when={selected() === null}>
                <div class="flex items-center justify-end gap-2">
                  <Show when={stamps().length}>
                    <Button
                      label="Cancel"
                      size="xs"
                      variant="ghost"
                      onClick={() => choose(stamps()[0]!)}
                    />
                  </Show>
                  <Button
                    label="Create event"
                    size="xs"
                    tone="primary"
                    variant="solid"
                    disabled={!draft()?.trim()}
                    onClick={add}
                  />
                </div>
              </Show>
            </fieldset>
          </div>
        </div>
      </Show>
    </div>
  )
}
