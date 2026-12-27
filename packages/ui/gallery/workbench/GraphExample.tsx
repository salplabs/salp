import { For, createSignal } from 'solid-js'
import {
  Card,
  GRAPH_METRICS as M,
  GraphCanvas,
  GraphChip,
  GraphChipAdd,
  GraphField,
  GraphFrame,
  GraphFrameItem,
  GraphNode,
  GraphPin,
  GraphRow,
  GraphWire,
  graphStyles,
  ToolbarButton,
  type GraphViewport
} from '@salpland/ui'

type Point = { x: number; y: number }
const EVENT = '#ec4899',
  RANDOM = '#f97316',
  FILTER = '#14b8a6',
  GROUP = '#8b5cf6',
  WIRE = '#f59e0b'

function wire(start: Point, end: Point) {
  const bend = Math.max(48, (end.x - start.x) / 2)
  return `M ${start.x} ${start.y} C ${start.x + bend} ${start.y}, ${end.x - bend} ${end.y}, ${end.x} ${end.y}`
}
/** Center of row `index` on a card edge. */
const pin = (card: Point & { width?: number }, index: number, side: 'left' | 'right') => ({
  x: side === 'left' ? card.x : card.x + (card.width ?? 248),
  y: card.y + M.headerHeight + M.bodyPadding + index * M.rowHeight + M.rowHeight / 2
})

/** Event chains next to the state they change, with group references as chips instead of wires. */
export function GraphExample() {
  const [viewport, setViewport] = createSignal<GraphViewport>({ x: 24, y: 24, scale: 0.9 })
  const [positions, setPositions] = createSignal<Record<string, Point>>({
    group: { x: 0, y: 0 },
    spawned: { x: 380, y: 0 },
    random: { x: 700, y: 0 },
    hurt: { x: 380, y: 230 },
    gate: { x: 700, y: 230 }
  })
  const [selected, setSelected] = createSignal<string | null>('random')
  const [weights, setWeights] = createSignal([90, 10])
  const [operator, setOperator] = createSignal('!=')
  const [chips, setChips] = createSignal([
    { group: 'calm', operation: 'add' as 'add' | 'remove' },
    { group: 'angry', operation: 'remove' as 'add' | 'remove' }
  ])
  const [hovered, setHovered] = createSignal(false)
  const toggleChip = (group: string) =>
    setChips(current =>
      current.map(entry =>
        entry.group === group
          ? {
              ...entry,
              operation: entry.operation === 'add' ? ('remove' as const) : ('add' as const)
            }
          : entry
      )
    )
  const removeChip = (group: string) =>
    setChips(current => current.filter(entry => entry.group !== group))
  const [status, setStatus] = createSignal('Drag cards, scrub a weight label or edit a chip.')
  const at = (id: string) => positions()[id]!
  let drag: { id: string | null; start: Point; origin: Point } | null = null

  const begin = (id: string | null) => (event: PointerEvent) => {
    event.stopPropagation()
    if (event.button !== 0) return
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    if (id) setSelected(id)
    drag = {
      id,
      start: { x: event.clientX, y: event.clientY },
      origin: id ? at(id) : { x: viewport().x, y: viewport().y }
    }
  }
  const move = (event: PointerEvent) => {
    if (!drag) return
    const dx = event.clientX - drag.start.x,
      dy = event.clientY - drag.start.y
    if (!drag.id) setViewport(view => ({ ...view, x: drag!.origin.x + dx, y: drag!.origin.y + dy }))
    else
      setPositions(current => ({
        ...current,
        [drag!.id!]: {
          x: drag!.origin.x + dx / viewport().scale,
          y: drag!.origin.y + dy / viewport().scale
        }
      }))
  }
  const card = (id: string) => ({
    ...at(id),
    onPointerDown: begin(id),
    onPointerMove: move,
    onPointerUp: () => {
      drag = null
    },
    selected: selected() === id
  })
  const node = (id: string, height: number) => ({ ...card(id), width: 248, height })
  const frameHeight =
    M.frameHeaderHeight + M.framePadding * 2 + M.frameItemHeight * 2 + M.frameItemPinHeight

  return (
    <Card
      class="col-span-full"
      title="Node graphs"
      description="Cards with pins, inline fields and reference chips on a pan and zoom canvas. Hosts compute geometry from the shared metrics."
    >
      <div class="h-[26rem] overflow-hidden rounded-lg border border-[var(--salp-border)]">
        <GraphCanvas
          viewport={viewport()}
          ariaLabel="Example graph"
          onPointerDown={begin(null)}
          onPointerMove={move}
          onPointerUp={() => {
            drag = null
          }}
          onWheel={event => {
            event.preventDefault()
            const scale = Math.min(
              2,
              Math.max(0.2, viewport().scale * (event.deltaY > 0 ? 0.9 : 1.1))
            )
            setViewport(view => ({ ...view, scale }))
          }}
          wires={
            <>
              <GraphWire
                path={wire(
                  {
                    x: at('group').x + 300 - M.framePadding,
                    y:
                      at('group').y +
                      M.frameHeaderHeight +
                      M.framePadding +
                      M.frameItemHeight * 2 +
                      M.frameItemPinHeight / 2
                  },
                  pin(at('hurt'), 0, 'left')
                )}
                color={WIRE}
                emphasis={selected() === 'hurt' ? 'related' : 'normal'}
                onSelect={() => setStatus('Selected the trigger wire')}
              />
              <GraphWire
                path={wire(pin(at('spawned'), 0, 'right'), pin(at('random'), 0, 'left'))}
                color={RANDOM}
              />
              <GraphWire
                path={wire(pin(at('hurt'), 0, 'right'), pin(at('gate'), 0, 'left'))}
                color={FILTER}
              />
            </>
          }
          overlay={
            <div class={`${graphStyles.panel} bottom-3 left-3`}>
              <ToolbarButton
                size="xs"
                icon="minus"
                label="Zoom out"
                onClick={() =>
                  setViewport(view => ({ ...view, scale: Math.max(0.2, view.scale - 0.2) }))
                }
              />
              <span class="w-10 text-center text-2xs tabular-nums text-[var(--salp-text-muted)]">{`${Math.round(viewport().scale * 100)}%`}</span>
              <ToolbarButton
                size="xs"
                icon="plus"
                label="Zoom in"
                onClick={() =>
                  setViewport(view => ({ ...view, scale: Math.min(2, view.scale + 0.2) }))
                }
              />
              <span role="status" class="ms-2 pe-1 text-2xs text-[var(--salp-text-muted)]">
                {status()}
              </span>
            </div>
          }
        >
          <GraphFrame
            {...card('group')}
            width={300}
            height={frameHeight}
            accent={GROUP}
            icon="folder"
            prefix="test:"
            title="angry"
            count={2}
            highlighted={hovered()}
            ariaLabel="Component group angry"
            headerProps={{ onPointerDown: begin('group') }}
          >
            <GraphFrameItem
              icon="box"
              title="Movement"
              ariaLabel="Movement"
              fields={
                <span class="w-28">
                  <GraphField
                    compact
                    label="value"
                    type="number"
                    value={0.35}
                    onCommit={value => setStatus(`Movement set to ${String(value)}`)}
                  />
                </span>
              }
            />
            <GraphFrameItem
              icon="box"
              title="Timer"
              ariaLabel="Timer"
              pins={[
                {
                  key: 'down',
                  label: 'time down event',
                  pin: (
                    <GraphPin
                      side="right"
                      color={WIRE}
                      shape="arrow"
                      connected
                      ariaLabel="Timer time down event"
                    />
                  )
                }
              ]}
            />
          </GraphFrame>
          <GraphNode
            {...node('spawned', M.headerHeight + M.bodyPadding * 2 + M.rowHeight)}
            accent={EVENT}
            icon="zap"
            prefix="minecraft:"
            title="entity_spawned"
            ariaLabel="Event entity spawned"
          >
            <GraphRow
              input={<GraphPin side="left" color={WIRE} shape="arrow" ariaLabel="Trigger" />}
              label="Trigger"
              outputLabel="Responses"
              output={
                <GraphPin
                  side="right"
                  color={RANDOM}
                  shape="arrow"
                  connected
                  ariaLabel="Responses"
                />
              }
            />
          </GraphNode>
          <GraphNode
            {...node('random', M.headerHeight + M.bodyPadding * 2 + M.rowHeight * 5)}
            accent={RANDOM}
            icon="shuffle"
            title="Randomize"
            kind="2 branches"
            ariaLabel="Randomize"
          >
            <GraphRow
              input={<GraphPin side="left" color={RANDOM} shape="arrow" connected ariaLabel="In" />}
              label="In"
            />
            <For each={weights()}>
              {(weight, index) => (
                <>
                  <GraphRow>
                    <GraphField
                      label={`Branch ${index() + 1}`}
                      type="number"
                      value={weight}
                      onCommit={value =>
                        setWeights(current =>
                          current.map((entry, position) =>
                            position === index() ? Number(value) : entry
                          )
                        )
                      }
                    />
                  </GraphRow>
                  <GraphRow class="ps-6">
                    <GraphChip
                      label={index() === 0 ? 'adult' : 'baby'}
                      prefix="test:"
                      color={GROUP}
                      operation="add"
                      onActivate={() => setStatus('Revealed the group')}
                      onRemove={() => setStatus('Removed a chip')}
                    />
                  </GraphRow>
                </>
              )}
            </For>
          </GraphNode>
          <GraphNode
            {...node('hurt', M.headerHeight + M.bodyPadding * 2 + M.rowHeight * 2)}
            accent={EVENT}
            icon="zap"
            prefix="test:"
            title="become_angry"
            ariaLabel="Event become angry"
          >
            <GraphRow
              input={
                <GraphPin side="left" color={WIRE} shape="arrow" connected ariaLabel="Trigger" />
              }
              label="Trigger"
              outputLabel="Responses"
              output={
                <GraphPin
                  side="right"
                  color={FILTER}
                  shape="arrow"
                  connected
                  ariaLabel="Responses"
                />
              }
            />
            <GraphRow label="Groups">
              <For each={chips()}>
                {chip => (
                  <GraphChip
                    label={chip.group}
                    color={GROUP}
                    operation={chip.operation}
                    active={hovered() && chip.group === 'angry'}
                    onHoverChange={value => setHovered(value && chip.group === 'angry')}
                    onToggleOperation={() => toggleChip(chip.group)}
                    onRemove={() => removeChip(chip.group)}
                  />
                )}
              </For>
              <GraphChipAdd
                ariaLabel="Add group change"
                groups={[
                  [
                    {
                      id: 'add-adult',
                      label: 'Add adult',
                      onSelect: () =>
                        setChips(current => [...current, { group: 'adult', operation: 'add' }])
                    }
                  ]
                ]}
              />
            </GraphRow>
          </GraphNode>
          <GraphNode
            {...node('gate', M.headerHeight + M.bodyPadding * 2 + M.rowHeight * 3)}
            accent={FILTER}
            icon="filter"
            title="Has component"
            kind="Condition"
            ariaLabel="Condition has component"
          >
            <GraphRow
              input={<GraphPin side="left" color={FILTER} shape="arrow" connected ariaLabel="In" />}
              label="In"
              outputLabel="Then"
              output={<GraphPin side="right" color={FILTER} shape="arrow" ariaLabel="Then" />}
            />
            <GraphRow>
              <GraphField
                label="operator"
                type="enum"
                value={operator()}
                options={['==', '!=', '<', '>']}
                onCommit={value => setOperator(String(value))}
              />
            </GraphRow>
            <GraphRow>
              <GraphField
                label="value"
                type="string"
                value="minecraft:is_baby"
                onCommit={value => setStatus(`Value set to ${String(value)}`)}
              />
            </GraphRow>
          </GraphNode>
        </GraphCanvas>
      </div>
    </Card>
  )
}
