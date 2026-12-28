import {
  classes,
  Badge,
  ComparisonSlider,
  Empty,
  Spinner,
  ToolbarButton,
  ViewportBar,
  ViewportNotice,
  ViewportSlot
} from '@salpland/ui'
import type { JSX } from '@solidjs/web'
import { createEffect, createSignal, For, onSettled, Show } from 'solid-js'
import { linkViews, type Size, type View } from './view'

export type Side = 'before' | 'after'
export type Mode = 'split' | 'slider' | 'pixels'
export const SIDES = ['before', 'after'] as const

const CHECKERBOARD =
  '[background-image:conic-gradient(color-mix(in_oklab,var(--salp-text)_7%,transparent)_25%,transparent_0_50%,color-mix(in_oklab,var(--salp-text)_7%,transparent)_0_75%,transparent_0)] [background-size:20px_20px]'
const BACKDROP =
  'bg-[radial-gradient(ellipse_at_50%_35%,var(--salp-surface-elevated),var(--salp-surface-muted)_75%)]'

function SideTag(props: { side: Side; only: boolean; note?: string }) {
  const text = () => {
    if (props.only) return props.side === 'after' ? 'New' : 'Removed'
    return props.side === 'after' ? 'After' : 'Before'
  }
  return (
    <ViewportNotice>
      <span class="font-semibold text-[var(--salp-text-highlighted)]">{text()}</span>
      <Show when={props.note}>
        <span class="ms-2 text-[var(--salp-text-muted)] tabular-nums">{props.note}</span>
      </Show>
    </ViewportNotice>
  )
}

/** The sides beside each other, or on top of each other with a slider between them. */
export function Compare(props: {
  sides: readonly Side[]
  mode: Mode
  checkerboard?: boolean
  note?: (side: Side) => string | undefined
  children: (side: Side) => JSX.Element
  overlay?: JSX.Element
}) {
  const [position, setPosition] = createSignal(50)
  const sliding = () => props.mode === 'slider' && props.sides.length === 2
  const clip = (side: Side) => {
    if (!sliding()) return undefined
    return side === 'before' ? `inset(0 ${100 - position()}% 0 0)` : `inset(0 0 0 ${position()}%)`
  }
  return (
    <div
      class={classes(
        'relative flex min-h-0 flex-1 flex-col gap-px overflow-hidden bg-[var(--salp-border)] sm:flex-row',
        { [BACKDROP]: sliding() }
      )}
    >
      <For each={props.sides}>
        {side => (
          <section
            aria-label={side === 'before' ? 'Before' : 'After'}
            class={classes(
              'min-h-0 min-w-0 overflow-hidden',
              sliding() ? 'absolute inset-0' : `relative flex-1 ${BACKDROP}`
            )}
            style={{ 'clip-path': clip(side) }}
          >
            <div class={classes('absolute inset-0', props.checkerboard && CHECKERBOARD)}>
              {props.children(side)}
            </div>
            <ViewportSlot
              position={sliding() && side === 'after' ? 'top-end' : 'top-start'}
              class="p-1"
            >
              <SideTag side={side} only={props.sides.length === 1} note={props.note?.(side)} />
            </ViewportSlot>
          </section>
        )}
      </For>
      <Show when={sliding()}>
        <ComparisonSlider
          label="Before and after"
          grab="handle"
          position={position()}
          onPositionChange={setPosition}
        />
      </Show>
      {props.overlay}
    </div>
  )
}

const sizeOf = (element: HTMLElement): Size => ({
  width: Math.max(1, element.clientWidth),
  height: Math.max(1, element.clientHeight)
})

/** Both sides in 3D, turned together. */
export function Compare3D<V extends View>(props: {
  sides: readonly Side[]
  mode: Mode
  dark: boolean
  open: (side: Side, canvas: HTMLCanvasElement, size: Size) => Promise<V>
  /** After all are open. */
  prepare?: (views: readonly V[]) => Promise<void>
  /** The views in the order of `sides`, and the one that leads. */
  onReady?: (views: readonly V[], lead: V) => (() => void) | void
  /** Controls of the one that leads, like its orientation. */
  corner?: JSX.Element
  bar?: JSX.Element
}) {
  const canvases = new Map<Side, HTMLCanvasElement>()
  const [lead, setLead] = createSignal<V>()
  const [failed, setFailed] = createSignal(false)
  const [hint, setHint] = createSignal(true)
  let views: V[] = []

  onSettled(() => {
    let disposed = false
    const cleanups: (() => void)[] = []
    const start = async () => {
      const opened = await Promise.allSettled(
        props.sides.map(async side => {
          const canvas = canvases.get(side)!
          return props.open(side, canvas, sizeOf(canvas.parentElement!))
        })
      )
      const ready = opened.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []))
      cleanups.push(() => ready.forEach(view => view.dispose()))
      const problem = opened.find(result => result.status === 'rejected')
      if (problem) throw problem.reason
      if (!disposed) await props.prepare?.(ready)
      if (disposed) return
      views = ready
      for (const view of ready) view.setDark(props.dark)
      const observer = new ResizeObserver(() =>
        props.sides.forEach((side, index) =>
          ready[index]!.resize(sizeOf(canvases.get(side)!.parentElement!))
        )
      )
      for (const canvas of canvases.values()) observer.observe(canvas.parentElement!)
      const linked = linkViews(ready)
      const stop = props.onReady?.(ready, linked.lead)
      cleanups.push(() => {
        observer.disconnect()
        linked.unlink()
        stop?.()
      })
      setLead(() => linked.lead)
    }
    void start()
      .catch(error => {
        console.error(error)
        if (!disposed) setFailed(true)
      })
      .finally(() => {
        if (disposed) for (const cleanup of cleanups.reverse()) cleanup()
      })
    return () => {
      disposed = true
      // Until the views are open, `start` cleans up itself.
      if (lead() || failed()) for (const cleanup of cleanups.reverse()) cleanup()
    }
  })
  createEffect(
    () => props.dark,
    dark => {
      for (const view of views) view.setDark(dark)
    }
  )

  const touch = matchMedia('(pointer: coarse)').matches
  return (
    <Compare
      sides={props.sides}
      mode={props.mode}
      overlay={
        <Show
          when={!failed()}
          fallback={
            <Empty
              class="absolute inset-0 bg-[var(--salp-surface-muted)]"
              icon="image"
              title="This can’t be shown"
              description="The file may be broken. The logs of the run say more."
            />
          }
        >
          <Show
            when={lead()}
            fallback={
              <ViewportSlot position="center">
                <Spinner size="lg" label="Loading" />
              </ViewportSlot>
            }
          >
            <ViewportSlot position="bottom-start" class="p-1 max-sm:hidden">
              <Show when={hint()}>
                <ViewportNotice icon="rotate-3d">
                  {touch
                    ? 'Drag to turn, pinch to zoom'
                    : 'Drag to turn, scroll to zoom, right-drag to move'}
                </ViewportNotice>
              </Show>
            </ViewportSlot>
            <ViewportSlot position="bottom-center" class="p-1">
              <ViewportBar ariaLabel="View" role="group" nowrap>
                {props.bar}
                <ToolbarButton
                  icon="scan"
                  label="Reset view"
                  size="xs"
                  onClick={() => lead()?.reset()}
                />
              </ViewportBar>
            </ViewportSlot>
            <Show when={props.corner}>
              <ViewportSlot position="bottom-end" class="p-1 max-sm:hidden">
                {props.corner}
              </ViewportSlot>
            </Show>
          </Show>
        </Show>
      }
    >
      {side => (
        <canvas
          ref={canvas => canvases.set(side, canvas)}
          aria-label={`${side === 'before' ? 'Before' : 'After'}, in 3D`}
          role="img"
          class="absolute inset-0 block cursor-grab active:cursor-grabbing"
          onPointerDown={() => setHint(false)}
        />
      )}
    </Compare>
  )
}

const LETTERS = { Added: 'A', Removed: 'D', Modified: 'M' } as const
const COLORS = {
  Added: 'text-[var(--salp-success)]',
  Removed: 'text-[var(--salp-danger)]',
  Modified: 'text-[var(--salp-warning)]'
} as const
/** The letter that Git and editors use. */
export function ChangeLetter(props: { change: Change }) {
  return (
    <span role="img" aria-label={props.change} class={classes('font-mono', COLORS[props.change])}>
      {LETTERS[props.change]}
    </span>
  )
}

const TONES = { Added: 'success', Removed: 'danger', Modified: 'warning' } as const
export type Change = keyof typeof TONES
export function ChangeBadge(props: { change: Change }) {
  return <Badge size="xs" shape="pill" tone={TONES[props.change]} label={props.change} />
}
