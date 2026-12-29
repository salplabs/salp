import {
  classes,
  createRowPool,
  Icon,
  Input,
  startDragCopy,
  ToolbarButton,
  ViewportBar
} from '@salpland/ui'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import type { DialogueController } from './DialogueChoices'
import type { DialogueCanvas } from './dialogueCanvas'

const HEIGHT = 30
export function DialogueScenes(props: { api: DialogueController; readOnly?: boolean }) {
  const api = props.api
  const items = api.filteredScenes
  const count = createMemo(() => items().length)
  const selected = createMemo(() => {
    const index = api.selectedSceneIndex[0]()
    const rows = items()
    if (rows[index]?.index === index) return index
    let low = 0,
      high = rows.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (rows[mid]!.index < index) low = mid + 1
      else high = mid
    }
    return rows[low]?.index === index ? low : -1
  })
  let list!: HTMLDivElement
  const [scroll, setScroll] = createSignal(0),
    [height, setHeight] = createSignal(360)
  const [destination, setDestination] = createSignal(-1)
  const [announcement, say] = createSignal('')
  const pool = createRowPool({
    count,
    rowHeight: () => HEIGHT,
    scrollTop: scroll,
    viewportHeight: height,
    overscan: () => 3,
    pinned: () => Math.max(0, selected())
  })
  let grabbed = -1,
    target = -1
  let cancel: (() => void) | undefined
  function reveal(at: number, focus = false, viewport = height()) {
    if (!list || at < 0) return
    if (at * HEIGHT < list.scrollTop) list.scrollTop = at * HEIGHT
    else if ((at + 1) * HEIGHT > list.scrollTop + viewport)
      list.scrollTop = (at + 1) * HEIGHT - viewport
    setScroll(list.scrollTop)
    if (focus)
      queueMicrotask(() =>
        list
          .querySelector<HTMLElement>('[data-scene-row="' + at + '"]')
          ?.focus({ preventScroll: true })
      )
  }
  createEffect(
    () => [selected(), height()] as const,
    ([at, viewport]) => reveal(at, false, viewport)
  )
  onSettled(() => {
    const resize = () => {
      if (list.clientHeight) setHeight(list.clientHeight)
    }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(resize)
    if (observer) observer.observe(list)
    else resize()
    return () => {
      observer?.disconnect()
      cancel?.()
    }
  })
  function drop(from: number, to: number) {
    const source = items()[from],
      goal = items()[to]
    if (!source || !goal || props.readOnly || from === to) return
    void api.reorderScenes(source.index, goal.index)
    say('Moved ' + source.scene.scene_tag + ' to position ' + (to + 1) + ' of ' + count())
    reveal(to, true)
  }
  function drag(event: PointerEvent, from: number) {
    if (props.readOnly || event.button !== 0 || grabbed >= 0) return
    if (event.pointerType === 'touch' && !(event.target as Element).closest('[data-grip]')) return
    const position = (y: number) => {
      const rect = list.getBoundingClientRect()
      return y < rect.top || y >= rect.bottom
        ? -1
        : Math.min(count() - 1, Math.floor((y - rect.top + list.scrollTop) / HEIGHT))
    }
    cancel?.()
    cancel = startDragCopy(event, {
      source: event.currentTarget as HTMLElement,
      onMove: ({ y }) => {
        const at = position(y)
        setDestination(at)
        return at >= 0
      },
      onDrop: ({ y }) => {
        drop(from, position(y))
        setDestination(-1)
      },
      onCancel: () => setDestination(-1)
    })
  }
  let typed = '',
    last = 0
  function key(event: KeyboardEvent, at: number) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return
    const moving = grabbed >= 0
    let next = moving ? target : at
    switch (event.key) {
      case 'Home':
        next = 0
        break
      case 'End':
        next = count() - 1
        break
      case 'PageDown':
        next += Math.floor(height() / HEIGHT)
        break
      case 'PageUp':
        next -= Math.floor(height() / HEIGHT)
        break
      case 'ArrowDown':
        next++
        break
      case 'ArrowUp':
        next--
        break
      case 'Escape':
        if (!moving) return
        reveal(grabbed)
        grabbed = -1
        setDestination(-1)
        say('Move canceled')
        break
      case 'Enter':
      case ' ':
        if (moving) {
          drop(grabbed, target)
          grabbed = -1
          setDestination(-1)
        } else if (event.key === ' ' && !props.readOnly) {
          grabbed = target = at
          setDestination(at)
          say(
            'Picked up ' +
              items()[at]!.scene.scene_tag +
              '. Use arrow keys to move, Space to drop or Escape to cancel.'
          )
        } else api.selectedSceneIndex[1](items()[at]!.index)
        event.preventDefault()
        event.stopPropagation()
        return
      default: {
        if (event.key.length !== 1 || moving) return
        const now = performance.now()
        typed = (now - last < 600 ? typed : '') + event.key.toLowerCase()
        last = now
        for (let i = 1; i <= count(); i++) {
          const candidate = (at + i) % count()
          if (items()[candidate]!.scene.scene_tag.toLowerCase().startsWith(typed)) {
            next = candidate
            break
          }
        }
      }
    }
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') return
    next = Math.max(0, Math.min(count() - 1, next))
    if (moving) {
      target = next
      setDestination(next)
      reveal(next)
      say('Position ' + (next + 1) + ' of ' + count())
    } else {
      api.selectedSceneIndex[1](items()[next]!.index)
      reveal(next, true)
    }
  }
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="shrink-0 p-2">
        <Input
          ariaLabel="Find a scene"
          placeholder="Find a scene…"
          size="sm"
          leading={<Icon name="search" size="sm" />}
          value={api.sceneQuery[0]()}
          onValueChange={value => api.sceneQuery[1](value)}
          clearable
        />
      </div>
      <div class="sr-only" aria-live="polite">
        {announcement()}
      </div>
      <Show when={!count()}>
        <p class="p-4 text-center text-xs text-[var(--salp-text-muted)]">
          {api.scenes().length ? 'No matching scenes.' : 'No scenes yet.'}
        </p>
      </Show>
      <div
        ref={list}
        role="listbox"
        aria-label="Scenes"
        class="min-h-0 flex-1 overflow-auto px-1.5 pb-2"
        onScroll={e => setScroll(e.currentTarget.scrollTop)}
      >
        <div class="relative" style={{ height: count() * HEIGHT + 'px' }}>
          <For each={pool.slots()}>
            {slot => {
              const at = createMemo(() => pool.rowAt(slot))
              const item = createMemo(() => items()[at()])
              const index = createMemo(() => items()[at()]?.index ?? -1)
              const invalid = createMemo(() => !!items()[at()]?.issues?.length)
              return (
                <Show when={item()}>
                  {entry => {
                    const choices = () => entry().scene.buttons?.length ?? 0
                    return (
                      <div
                        role="option"
                        aria-selected={selected() === at() ? 'true' : 'false'}
                        aria-posinset={at() + 1}
                        aria-setsize={count()}
                        data-scene-row={at()}
                        tabindex={at() === Math.max(0, selected()) ? 0 : -1}
                        class={classes(
                          'group/outline absolute inset-x-0 flex h-7 cursor-pointer select-none items-center gap-2 rounded-md px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--salp-accent)]/60',
                          selected() === at()
                            ? 'bg-[var(--salp-state-selected)]'
                            : 'hover:bg-[var(--salp-state-hover)]',
                          destination() === at() && 'ring-2 ring-inset ring-[var(--salp-accent)]'
                        )}
                        style={{ top: at() * HEIGHT + 'px' }}
                        onKeyDown={e => key(e, at())}
                        onClick={() => api.selectedSceneIndex[1](entry().index)}
                        onPointerDown={e => drag(e, at())}
                        onBlur={() => {
                          if (grabbed === at()) {
                            grabbed = -1
                            setDestination(-1)
                          }
                        }}
                      >
                        <Show when={!props.readOnly}>
                          <span
                            data-grip=""
                            class="touch-none cursor-grab text-[var(--salp-text-dimmed)]"
                          >
                            <Icon name="grip-vertical" size="xs" />
                          </span>
                        </Show>
                        <span class="flex size-5 shrink-0 items-center justify-center rounded bg-[var(--salp-surface-muted)] font-mono text-3xs text-[var(--salp-accent)]">
                          {index() + 1}
                        </span>
                        <span class="min-w-0 flex-1 truncate">
                          {entry().scene.scene_tag || 'Untitled scene'}
                          <span class="sr-only">{', ' + choices() + ' choices'}</span>
                        </span>
                        <Show when={invalid()}>
                          <Icon
                            name="circle-alert"
                            size="xs"
                            aria-label="Has problems"
                            class="text-[var(--salp-danger)]"
                          />
                        </Show>
                        <Show when={choices()}>
                          <span class="text-[var(--salp-text-muted)]">{choices()}</span>
                        </Show>
                      </div>
                    )
                  }}
                </Show>
              )
            }}
          </For>
        </div>
      </div>
    </div>
  )
}

export function DialogueMap(props: { api: DialogueController }) {
  let place!: HTMLDivElement
  const [canvas, setCanvas] = createSignal<DialogueCanvas>()
  const [error, setError] = createSignal(false)
  createEffect(
    () => props.api.file(),
    file => {
      let disposed = false,
        instance: DialogueCanvas | undefined
      void import('./dialogueCanvas')
        .then(({ DialogueCanvas }) => {
          if (disposed) return
          instance = new DialogueCanvas(file, index => props.api.selectedSceneIndex[1](index))
          place.append(instance.view.element)
          instance.view.measure()
          setCanvas(instance)
          setError(false)
        })
        .catch(() => {
          if (!disposed) setError(true)
        })
      return () => {
        disposed = true
        instance?.dispose()
      }
    }
  )
  createEffect(
    () => [canvas(), props.api.selectedRows()?.id] as const,
    ([map, id]) => map?.select(id)
  )
  const zoom = (factor: number) =>
    canvas()?.view.zoom(factor, place.clientWidth / 2, place.clientHeight / 2)
  return (
    <div class="relative min-h-0 flex-1 overflow-hidden bg-[var(--salp-graph-canvas)]">
      <div ref={place} class="absolute inset-0" />
      <Show when={error()}>
        <p role="alert" class="relative p-4 text-xs">
          Could not load the scene map.
        </p>
      </Show>
      <Show
        when={props.api.scenes().length}
        fallback={<p class="relative p-4 text-xs">Add a scene to see how choices connect.</p>}
      >
        <ViewportBar class="absolute bottom-2 right-2" ariaLabel="Map view">
          <ToolbarButton label="Zoom out" icon="zoom-out" size="xs" onClick={() => zoom(1 / 1.2)} />
          <ToolbarButton label="Zoom in" icon="zoom-in" size="xs" onClick={() => zoom(1.2)} />
          <ToolbarButton
            label="Fit to view"
            icon="maximize"
            size="xs"
            onClick={() => canvas()?.view.fit()}
          />
        </ViewportBar>
      </Show>
    </div>
  )
}
