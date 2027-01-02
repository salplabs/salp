import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import type { VirtualAnchor } from '@ui-sdk/core'
import { announce } from './announce'
import { Popover } from './overlays/popover'
import type { OverlayPlacement } from './overlays/types'
import { Button } from './button'

type GuidedTourAction = {
  id: string
  label: string
  icon?: string
  variant?: 'primary' | 'secondary'
  /** Where the tour goes after the action runs; it stays on the step by default. */
  then?: 'next' | 'finish'
  onSelect(): void
}

/** An element on the page, the first visible match of a selector or found by a function, that may mount after the step opens. */
type GuidedTourTarget = string | (() => Element | null | undefined)

export type GuidedTourStep = {
  id: string
  title: string
  content: JSX.Element
  target?: GuidedTourTarget
  placement?: OverlayPlacement
  actions?: readonly GuidedTourAction[]
}

type GuidedTourCloseReason = 'complete' | 'dismiss'

type GuidedTourProps = {
  open: boolean
  /** Names the tour for assistive technology, such as `Your first mob`. */
  label: string
  steps: readonly GuidedTourStep[]
  step: number
  onStepChange(step: number): void
  onClose(reason: GuidedTourCloseReason): void
  doneLabel?: string
  class?: string
}

function visibleElement(found: Element | null | undefined): HTMLElement | null {
  if (!(found instanceof HTMLElement) || !found.isConnected) return null
  // Hidden tabs and collapsed regions keep their elements but have no boxes to point at.
  return found.getClientRects().length > 0 ? found : null
}

function findTarget(target: GuidedTourTarget): HTMLElement | null {
  try {
    if (typeof target !== 'string') return visibleElement(target())
    for (const match of document.querySelectorAll(target)) {
      const visible = visibleElement(match)
      if (visible) return visible
    }
    return null
  } catch {
    return null
  }
}

/** Runs `callback` at most once per frame; `cancel` uses the scheduler that queued it. */
function perFrame(callback: () => void) {
  let pending: { cancel(): void } | null = null
  const run = () => {
    pending = null
    callback()
  }
  return {
    schedule() {
      if (pending) return
      if (typeof requestAnimationFrame === 'function') {
        const id = requestAnimationFrame(run)
        pending = { cancel: () => cancelAnimationFrame(id) }
      } else {
        const id = setTimeout(run, 16)
        pending = { cancel: () => clearTimeout(id) }
      }
    },
    cancel() {
      pending?.cancel()
      pending = null
    }
  }
}

/** Page changes that can show, hide or move a tour target. */
function observeLayout(onChange: () => void) {
  const observer = new MutationObserver(onChange)
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden', 'class', 'style', 'data-state', 'aria-hidden']
  })
  return () => observer.disconnect()
}

/**
 * Follows a tour target that may appear later, such as a panel a step's action opens.
 * Resolves again at most once per frame while the page changes.
 */
export function useTourTarget(
  target: () => GuidedTourTarget | undefined,
  active: () => boolean = () => true
) {
  const [element, setElement] = createSignal<HTMLElement | null>(null, { ownedWrite: true })
  createEffect(
    () => (active() ? target() : undefined),
    value => {
      if (!value || typeof document === 'undefined') {
        setElement(null)
        return
      }
      const resolve = perFrame(() => setElement(findTarget(value)))
      setElement(findTarget(value))
      const stop = observeLayout(resolve.schedule)
      return () => {
        stop()
        resolve.cancel()
      }
    }
  )
  return element
}

type Box = { top: number; left: number; width: number; height: number }

/** A click-through ring around the element a tour step points at; it follows scrolling and resizing. */
function TourSpotlight(props: { target: HTMLElement | null; padding?: number }) {
  const [box, setBox] = createSignal<Box | null>(null, { ownedWrite: true })
  createEffect(
    () => props.target,
    target => {
      if (!target || typeof window === 'undefined') {
        setBox(null)
        return
      }
      const measure = () => {
        const pad = untrack(() => props.padding ?? 4)
        const rect = target.getBoundingClientRect()
        const next = {
          top: rect.top - pad,
          left: rect.left - pad,
          width: rect.width + pad * 2,
          height: rect.height + pad * 2
        }
        const previous = untrack(box)
        if (
          previous?.top !== next.top ||
          previous.left !== next.left ||
          previous.width !== next.width ||
          previous.height !== next.height
        )
          setBox(next)
      }
      const frame = perFrame(measure)
      measure()
      // A panel opening elsewhere moves the target without resizing it.
      const stop = observeLayout(frame.schedule)
      const resize =
        typeof ResizeObserver === 'function' ? new ResizeObserver(frame.schedule) : null
      resize?.observe(target)
      resize?.observe(document.documentElement)
      window.addEventListener('scroll', frame.schedule, true)
      window.addEventListener('resize', frame.schedule)
      return () => {
        stop()
        resize?.disconnect()
        window.removeEventListener('scroll', frame.schedule, true)
        window.removeEventListener('resize', frame.schedule)
        frame.cancel()
      }
    }
  )
  return (
    <Show when={box()}>
      {current => (
        <Portal mount={document.body}>
          <div
            aria-hidden="true"
            data-slot="tour-spotlight"
            class="salp-tour-spotlight pointer-events-none fixed z-[105] rounded-md outline-2 outline-offset-0 outline-[var(--salp-accent)] outline-solid shadow-[0_0_0_4px_color-mix(in_srgb,var(--salp-accent)_25%,transparent)] motion-safe:transition-[top,left,width,height] motion-safe:duration-[var(--salp-motion-normal)]"
            style={{
              top: `${current().top}px`,
              left: `${current().left}px`,
              width: `${current().width}px`,
              height: `${current().height}px`
            }}
          />
        </Portal>
      )}
    </Show>
  )
}

/** `Step 2 of 6` with a dot per step; only the text is read out. */
export function TourStepIndicator(props: { step: number; total: number; class?: string }) {
  const steps = createMemo(() => Array.from({ length: Math.max(0, props.total) }, (_, i) => i))
  return (
    <div
      data-slot="tour-step-indicator"
      class={`salp-tour-step-indicator flex min-w-0 items-center gap-2 text-xs text-[var(--salp-text-muted)] ${props.class ?? ''}`}
    >
      <span class="flex items-center gap-1" aria-hidden="true">
        <For each={steps()} keyed={false}>
          {index => (
            <span
              data-current={index() === props.step ? '' : undefined}
              data-done={index() < props.step ? '' : undefined}
              class="size-1.5 rounded-full bg-[var(--salp-border)] data-[current]:w-3 data-[current]:bg-[var(--salp-accent)] data-[done]:bg-[color-mix(in_srgb,var(--salp-accent)_55%,transparent)] motion-safe:transition-[width,background-color] motion-safe:duration-[var(--salp-motion-fast)]"
            />
          )}
        </For>
      </span>
      <span class="whitespace-nowrap">
        Step {props.step + 1} of {props.total}
      </span>
    </div>
  )
}

function viewportAnchor(): VirtualAnchor {
  return {
    getBoundingClientRect: () => ({
      x: (typeof window === 'undefined' ? 0 : window.innerWidth) / 2,
      y: (typeof window === 'undefined' ? 0 : window.innerHeight) / 3,
      width: 0,
      height: 0
    })
  }
}

/**
 * A controlled, non-modal walkthrough. Each step points at an element when it can find one,
 * and otherwise shows centred on the window, so the page stays usable while the card is open.
 */
export function GuidedTour(props: GuidedTourProps) {
  const total = () => props.steps.length
  const index = () => Math.min(Math.max(0, props.step), Math.max(0, total() - 1))
  const current = createMemo(() => props.steps[index()])
  const last = () => index() >= total() - 1
  const hasPrimary = () => !!current()?.actions?.some(action => action.variant === 'primary')
  const target = useTourTarget(
    () => current()?.target,
    () => props.open
  )
  const centred = viewportAnchor()
  const anchor = () => target() ?? centred
  const placement = (): OverlayPlacement =>
    target() ? (current()?.placement ?? 'bottom') : 'bottom'
  createEffect(
    () => (props.open ? current()?.title : undefined),
    title => {
      if (title) announce(`${title}. Step ${untrack(index) + 1} of ${untrack(total)}.`)
    }
  )
  const go = (next: number) => {
    if (next >= total()) return props.onClose('complete')
    props.onStepChange(Math.max(0, next))
  }
  return (
    <Show when={props.open && current()}>
      {step => (
        <>
          <TourSpotlight target={target()} />
          <Popover
            open
            onOpenChange={open => {
              if (!open) props.onClose('dismiss')
            }}
            anchor={anchor()}
            placement={placement()}
            ariaLabel={props.label}
            title={step().title}
            preventOutsideClose
            modal={false}
            dropThrough
            class={`salp-guided-tour w-[min(22rem,calc(100vw-1rem))] ${props.class ?? ''}`}
          >
            <div data-slot="tour-step" data-step={step().id} class="flex flex-col gap-3 text-ui">
              <div class="flex flex-col gap-2 text-[var(--salp-text)]">{step().content}</div>
              <Show when={step().actions?.length}>
                <div data-slot="tour-actions" class="flex flex-wrap gap-2">
                  <For each={step().actions ?? []} keyed={action => action.id}>
                    {action => (
                      <Button
                        size="sm"
                        variant={action().variant === 'primary' ? 'solid' : 'soft'}
                        tone={action().variant === 'primary' ? 'primary' : 'default'}
                        icon={action().icon}
                        label={action().label}
                        onClick={() => {
                          const then = action().then
                          action().onSelect()
                          if (then === 'finish') props.onClose('complete')
                          else if (then === 'next') go(index() + 1)
                        }}
                      />
                    )}
                  </For>
                </div>
              </Show>
              <div
                data-slot="tour-footer"
                class="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--salp-border)] pt-3"
              >
                <TourStepIndicator step={index()} total={total()} />
                <div class="ms-auto flex items-center gap-1.5">
                  <Show when={!last()}>
                    <Button
                      size="sm"
                      variant="ghost"
                      label="Skip tour"
                      onClick={() => props.onClose('dismiss')}
                    />
                  </Show>
                  <Show when={index() > 0}>
                    <Button size="sm" variant="soft" label="Back" onClick={() => go(index() - 1)} />
                  </Show>
                  <Button
                    size="sm"
                    variant={hasPrimary() ? 'soft' : 'solid'}
                    tone={hasPrimary() ? 'default' : 'primary'}
                    label={last() ? (props.doneLabel ?? 'Done') : 'Next'}
                    onClick={() => go(index() + 1)}
                  />
                </div>
              </div>
            </div>
          </Popover>
        </>
      )}
    </Show>
  )
}
