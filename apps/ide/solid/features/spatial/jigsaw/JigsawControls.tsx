import { createEffect, createSignal } from 'solid-js'
import {
  Input,
  Slider,
  ToolbarButton,
  ToolbarToggleButton,
  TooltipArea,
  ViewportBar,
  ViewportBarDivider,
  classes
} from '@salplabs/ui'
import type { JigsawRuntime } from './createJigsawRuntime'

export function JigsawControls(props: { runtime: JigsawRuntime }) {
  const e = props.runtime.editor
  const [seed, setSeed] = createSignal(String(e.seed())),
    [depth, setDepth] = createSignal(e.depthOverride() ?? e.structure()?.maxDepth ?? 1)
  let lastSeed = e.seed(),
    lastDepth = depth()
  createEffect(
    () => e.seed(),
    value => {
      if (value !== lastSeed) {
        lastSeed = value
        setSeed(String(value))
      }
    }
  )
  createEffect(
    () => e.depthOverride() ?? e.structure()?.maxDepth ?? 1,
    value => {
      if (value !== lastDepth) {
        lastDepth = value
        setDepth(value)
      }
    }
  )
  const commitSeed = () => {
    const value = Number(seed())
    if (Number.isFinite(value) && value >= 0) void e.setSeed(Math.trunc(value))
    else setSeed(String(e.seed()))
  }
  const open = () => e.connectors().filter(entry => entry.state === 'open').length
  const overridden = () => e.depthOverride() !== null
  return (
    <ViewportBar ariaLabel="Jigsaw assembly" class="gap-1.5 px-1.5">
      <form
        class="flex items-center gap-1"
        onSubmit={event => {
          event.preventDefault()
          commitSeed()
        }}
      >
        <span class="text-[var(--salp-text-muted)]">Seed</span>
        <Input
          ariaLabel="Jigsaw seed"
          value={seed()}
          onValueChange={setSeed}
          inputProps={{ onBlur: commitSeed, inputmode: 'numeric' }}
          size="xs"
          class="w-24 font-mono"
        />
        <ToolbarButton
          label="Try another layout"
          icon="dices"
          size="xs"
          disabled={e.busy[0]()}
          onClick={() => void e.reroll()}
        />
      </form>
      <ViewportBarDivider />
      <span class="text-[var(--salp-text-muted)]">Depth</span>
      <Slider
        ariaLabel="Assembly depth"
        value={depth()}
        onValueChange={setDepth}
        min={0}
        max={20}
        step={1}
        onValueCommit={value =>
          void e.setDepthOverride(value === (e.structure()?.maxDepth ?? 1) ? null : value)
        }
        class="w-24"
        size="xs"
      />
      <TooltipArea
        content={
          overridden()
            ? `Preview depth; the structure uses ${e.structure()?.maxDepth ?? 1}`
            : "The structure's max depth"
        }
      >
        <span
          class={classes(
            'w-9 tabular-nums',
            overridden() ? 'text-[var(--salp-accent)]' : 'text-[var(--salp-text-highlighted)]'
          )}
        >
          {overridden() ? `${depth()}/${e.structure()?.maxDepth ?? 1}` : String(depth())}
        </span>
      </TooltipArea>
      <ViewportBarDivider />
      <ToolbarToggleButton
        label="Piece bounds"
        icon="box-select"
        pressed={props.runtime.view.pieces}
        onPressedChange={value => {
          props.runtime.setView(draft => {
            draft.pieces = value
          })
        }}
        size="xs"
      />
      <ToolbarToggleButton
        label="Connectors"
        icon="plug"
        pressed={props.runtime.view.connectors}
        onPressedChange={value => {
          props.runtime.setView(draft => {
            draft.connectors = value
          })
        }}
        size="xs"
      />
      <ViewportBarDivider />
      <span class="px-1 tabular-nums text-[var(--salp-text-muted)]">
        {`${e.pieces().length} piece${e.pieces().length === 1 ? '' : 's'}`}
        <span class={open() ? 'text-[var(--salp-warning)]' : ''}>
          {open() ? ` · ${open()} open` : ''}
        </span>
      </span>
      <ToolbarButton
        label="Undo"
        tooltip={e.canUndo() ? 'Undo' : 'Nothing to undo'}
        icon="undo-2"
        shortcuts={['Meta', 'Z']}
        disabled={!e.canUndo() || e.busy[0]()}
        size="xs"
        onClick={() => void e.undo()}
      />
      <ToolbarButton
        label="Redo"
        icon="redo-2"
        shortcuts={['Meta', 'Shift', 'Z']}
        disabled={!e.canRedo() || e.busy[0]()}
        size="xs"
        onClick={() => void e.redo()}
      />
    </ViewportBar>
  )
}
