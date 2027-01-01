import {
  children,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  Show,
  untrack,
  useContext
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  animateMorphBox,
  createMorphMotion,
  measureMorphBox,
  morphBorders,
  morphTimings,
  type MorphBox,
  type MorphPreset
} from './animation'
import { prefersReducedMotion } from '../motion'
import { createMorphPresence } from './presence'
import { morphOriginTransform, type MorphOrigin } from './origin'
import { assertPhase } from '@salplabs/task-queue'
import { classes } from '../classes'

export type MorphPhase =
  | 'collapsed'
  | 'opening-main'
  | 'opening-companion'
  | 'expanded'
  | 'closing-companion'
  | 'closing-main'

const MORPH_PHASES = [
  'collapsed',
  'opening-main',
  'opening-companion',
  'expanded',
  'closing-companion',
  'closing-main'
] as const satisfies readonly MorphPhase[]

function transitionMorphPhase(current: MorphPhase, next: MorphPhase, event: string): MorphPhase {
  assertPhase(current, MORPH_PHASES, event)
  assertPhase(next, MORPH_PHASES, `${event}:target`)
  return next
}
/** `expanded` keeps the open header layout until the main has folded; `folding` lets expanded-only chrome fade first. */
export type MorphSurfaceState = {
  readonly phase: MorphPhase
  readonly expanded: boolean
  readonly folding: boolean
}
const MorphContext = createContext<MorphSurfaceState>()
export function useMorphSurface(): MorphSurfaceState {
  return useContext(MorphContext)
}
const MorphFitContext = createContext<(measure: () => void) => () => void>(() => () => {})
/** Run `measure` synchronously before each expanded measurement, so content sized from its own layout is final in the morph's target. Outside a surface it never runs. */
export function useMorphFit(measure: () => void): void {
  onCleanup(useContext(MorphFitContext)(measure))
}
export type MorphSurfaceProps = {
  expanded: boolean
  /** Set false to withdraw an expanded surface by fading it out in place instead of folding it into its pill first. */
  foldOnClose?: boolean
  /** Keep the panel's elements, hidden, while the surface is folded, so it opens again without making them anew. */
  keepPanel?: boolean
  /** Withdraw the entire surface after its close sequence, including a loading pill. */
  visible?: boolean
  /** Delay entry while a positioned host is establishing stable geometry. */
  ready?: boolean
  collapsed?: JSX.Element
  /** One header owner is shared by the compact and expanded surface. */
  header?: JSX.Element
  children: JSX.Element
  companion?: JSX.Element
  preset?: MorphPreset
  /** `top-center` grows symmetrically down from a centered pill, such as a title bar search; `bottom-start` grows up and right from a status bar pill. */
  anchor?: 'top-start' | 'top-center' | 'bottom-start' | 'bottom-center'
  /** Select the vertical entry edge and scale anchor; pills never travel horizontally. */
  origin?: MorphOrigin
  width?: number
  collapsedWidth?: number
  companionWidth?: number
  maxHeight?: string
  class?: JSX.ClassValue
  companionClass?: JSX.ClassValue
  ref?: (element: HTMLDivElement) => void
  onPhaseChange?: (phase: MorphPhase) => void
  onExpanded?: () => void
  onCollapsed?: () => void
  onHidden?: () => void
}
const SURFACE =
  'salp-morph-surface relative z-10 flex min-h-0 min-w-0 flex-col overflow-hidden transition-[background-color,border-color,box-shadow] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none border border-[var(--salp-floating-border)] bg-[var(--salp-floating-surface)] shadow-[var(--salp-floating-shadow)]'
const COMPANION =
  'salp-morph-companion relative overflow-hidden rounded-xl border border-[var(--salp-floating-border)] bg-[var(--salp-floating-surface)] shadow-[var(--salp-floating-shadow)]'

/** A single measured surface owns both shapes. Panels keep their fixed natural width during the morph. */
export function MorphSurface(props: MorphSurfaceProps) {
  // A surface that opens as it mounts makes its panel at once: one render and one layout, not a
  // compact shape first.
  const opens = untrack(() => props.expanded && props.visible !== false && props.ready !== false)
  const [phase, setPhase] = createSignal<MorphPhase>(opens ? 'opening-main' : 'collapsed')
  const [displayExpanded, setDisplayExpanded] = createSignal(opens)
  const fits = new Set<() => void>()
  const state: MorphSurfaceState = {
    get phase() {
      return phase()
    },
    get expanded() {
      return displayExpanded()
    },
    get folding() {
      return phase() === 'closing-companion' || phase() === 'closing-main'
    }
  }
  const fit = (measure: () => void) => {
    fits.add(measure)
    return () => {
      fits.delete(measure)
    }
  }
  return (
    <MorphContext value={state}>
      <MorphFitContext value={fit}>
        <MorphSurfaceContent
          {...props}
          controller={{ opens, phase, setPhase, displayExpanded, setDisplayExpanded, fits }}
        />
      </MorphFitContext>
    </MorphContext>
  )
}

type Controller = {
  opens: boolean
  phase: () => MorphPhase
  setPhase: (value: MorphPhase) => unknown
  displayExpanded: () => boolean
  setDisplayExpanded: (value: boolean) => unknown
  fits: ReadonlySet<() => void>
}
function MorphSurfaceContent(props: MorphSurfaceProps & { controller: Controller }) {
  const { opens, phase, setPhase, displayExpanded, setDisplayExpanded, fits } = untrack(
    () => props.controller
  )
  const [panelPresent, setPanelPresent] = createSignal(opens)
  const [prepared, setPrepared] = createSignal(false)
  const [panelTop, setPanelTop] = createSignal(0)
  let lastCollapsed: JSX.Element
  const [companionVisible, setCompanionVisible] = createSignal(false)
  const collapsed = children(() => props.collapsed)
  const header = children(() => props.header)
  const companion = children(() => props.companion)
  const hasCollapsed = createMemo(() => collapsed() != null && collapsed() !== false)
  const hasCompanion = createMemo(() => companion() != null && companion() !== false)
  // A panel that appears without a shape before it has its full size from the start. It fades in and
  // settles from its origin, as it leaves, which costs no layout per frame.
  const [reshaping, setReshaping] = createSignal(untrack(() => !opens || props.preset === 'summon'))
  const morphing = createMemo(
    () => reshaping() && (phase() === 'opening-main' || phase() === 'closing-main')
  )
  const width = createMemo(() => `min(${props.width ?? 320}px, calc(100vw - 2rem))`)
  const centered = () => props.anchor === 'bottom-center' || props.anchor === 'top-center'
  const bottom = () => props.anchor === 'bottom-center' || props.anchor === 'bottom-start'
  const motion = createMorphMotion()
  let surface: HTMLDivElement | undefined
  let headerElement: HTMLDivElement | undefined
  let compactElement: HTMLDivElement | undefined
  let panelElement: HTMLDivElement | undefined
  let companionElement: HTMLElement | undefined
  // Header height in its compact form; the fold targets it while the expanded header stays laid out.
  let collapsedHeader = 0
  let isFirst = opens
  let revision = 0
  let resizeRevision = 0
  let resizing = false
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let release: (() => void) | undefined
  let previousBox: MorphBox | undefined
  let observer: ResizeObserver | undefined
  let compactObserver: ResizeObserver | undefined
  // Last settled pill box; a pill whose label changes springs from it to its new size.
  let compactBox: MorphBox | undefined
  let mutations: MutationObserver | undefined
  const watchContent = () => {
    mutations?.disconnect()
    for (const element of [panelElement, headerElement])
      if (element)
        mutations?.observe(element, { childList: true, subtree: true, characterData: true })
  }
  const presence = createMorphPresence({
    opens,
    expanded: () => props.expanded,
    enabled: () => props.ready !== false,
    active: () => phase() !== 'collapsed',
    compact: () => hasCollapsed() || !!header(),
    visible: () => props.visible !== false,
    element: () => surface,
    motion,
    origin: () => props.origin ?? props.anchor ?? 'top-start',
    ready: () => setPrepared(true),
    onHidden: () => {
      setPrepared(false)
      untrack(() => props.onHidden)?.()
    }
  })
  const paintedCollapsed = createMemo(() => {
    const current = collapsed()
    if (current != null && current !== false) {
      lastCollapsed = current
      return current
    }
    return presence.present() && phase() === 'collapsed' ? lastCollapsed : undefined
  })
  const changePhase = (next: MorphPhase) => {
    const current = untrack(phase)
    const resolved = transitionMorphPhase(current, next, 'morph')
    setPhase(resolved)
    untrack(() => props.onPhaseChange)?.(resolved)
  }
  const cancelWait = () => {
    clearTimeout(timer)
    timer = undefined
    release?.()
    release = undefined
  }
  const animates = () => !prefersReducedMotion() && typeof surface?.animate === 'function'
  const originTransform = (element: HTMLElement) =>
    morphOriginTransform(
      element,
      untrack(() => props.origin ?? props.anchor ?? 'top-start')
    )
  const wait = (duration: number) =>
    !animates()
      ? Promise.resolve()
      : new Promise<void>(resolve => {
          release = resolve
          timer = setTimeout(() => {
            timer = undefined
            release = undefined
            resolve()
          }, duration)
        })
  const box = (expanded: boolean): MorphBox =>
    untrack(() => {
      const element = surface!
      const edge = morphBorders(element)
      if (expanded) {
        for (const fit of fits) fit()
        const natural = () => ({
          width:
            (panelElement?.getBoundingClientRect().width ||
              Math.min(props.width ?? 320, innerWidth - 32)) + edge.x,
          height: (headerElement?.offsetHeight ?? 0) + (panelElement?.offsetHeight ?? 0) + edge.y,
          radius: props.preset === 'summon' ? 16 : 12,
          opacity: 1,
          lift: 0
        })
        // Nothing holds its height, so this needs no writes, which would lay it out twice more.
        if (!element.style.height && !resizing) return natural()
        // The panel flexes inside the animated frame. Measure its natural bounds
        // synchronously outside that height constraint, including a filled native
        // animation; restore before paint so ResizeObserver cannot feed the old
        // pinned height back into the next resize target.
        const height = element.style.getPropertyValue('height')
        const priority = element.style.getPropertyPriority('height')
        element.style.setProperty('height', 'auto', 'important')
        try {
          return natural()
        } finally {
          if (height) element.style.setProperty('height', height, priority)
          else element.style.removeProperty('height')
        }
      }
      const height =
        (displayExpanded() ? collapsedHeader : (headerElement?.offsetHeight ?? 0)) +
        (hasCollapsed() ? (compactElement?.offsetHeight ?? 0) : header() ? 0 : 32) +
        edge.y
      return {
        width: props.collapsedWidth ?? (compactElement?.offsetWidth || 160) + edge.x,
        height,
        radius: hasCollapsed() || header() ? height / 2 : 16,
        opacity: hasCollapsed() || header() ? 1 : 0,
        lift: !hasCollapsed() && !header() && bottom() ? 8 : 0
      }
    })
  type Frame = { opacity: number; transform: string }
  /** A panel without a shape before it has its full size at once: it fades in and settles from its origin. */
  async function appear(valid: () => boolean, hasActions: boolean) {
    const element = surface!
    const { open, settle } = morphTimings.panel
    const transform = originTransform(element)
    if (animates()) motion.pin(element, { opacity: '0', transform })
    setPrepared(true)
    void motion.play(
      element,
      { opacity: [0, 1], transform: [transform, 'none'] },
      { duration: open / 1000, bounce: 0.12 }
    )
    if (panelElement)
      void motion.play(
        panelElement,
        { opacity: [0, 1] },
        { duration: 0.14, delay: 0.06, ease: [0.32, 0.72, 0, 1] }
      )
    await wait(open + settle)
    if (!valid()) return
    previousBox = box(true)
    await finishOpening('panel', valid, hasActions)
  }
  /** Leaves without folding: it fades and settles toward its origin from the open shape. */
  async function withdraw(valid: () => boolean) {
    const element = surface!
    changePhase('closing-main')
    if (animates()) {
      const { opacity, transform } = getComputedStyle(element)
      await motion.play(
        element,
        {
          opacity: [Number(opacity || 1), 0],
          transform: [
            transform === 'none' ? 'translate(0px, 0px) scale(1, 1)' : transform,
            originTransform(element)
          ]
        },
        { duration: 0.14, ease: 'easeIn' }
      )
    }
    if (!valid()) return
    setCompanionVisible(false)
    if (!untrack(() => props.keepPanel)) setPanelPresent(false)
    setDisplayExpanded(false)
    changePhase('collapsed')
    untrack(() => props.onCollapsed)?.()
    presence.hide()
    // Restore inline styles only after the surface has unmounted, so it never flashes opaque.
    await Promise.resolve()
    motion.stop()
    motion.restore()
  }
  /**
   * Grows out of the pill or folds back into it, from where an interrupted motion left off. Returns
   * the shape that it ends with, unless something newer took over.
   */
  async function reshape(
    expanded: boolean,
    preset: MorphPreset,
    valid: () => boolean,
    from: { surface?: MorphBox; panel?: Frame; compact?: Frame },
    reversing: boolean
  ): Promise<MorphBox | undefined> {
    const element = surface!
    const timing = morphTimings[preset]
    const target = box(expanded)
    const start = from.surface ?? box(!expanded)
    if (!untrack(prepared)) {
      start.opacity = 0
      start.transform =
        preset === 'summon' && start.lift
          ? `translateY(${start.lift}px) scale(0.96)`
          : originTransform(element)
    }
    if (animates())
      motion.pin(element, {
        width: `${start.width}px`,
        height: `${start.height}px`,
        'border-radius': `${start.radius}px`,
        opacity: `${start.opacity}`,
        transform: start.transform ?? 'none'
      })
    setPrepared(true)
    void animateMorphBox(motion, element, start, target, preset, expanded)
    if (panelElement)
      void motion.play(
        panelElement,
        {
          opacity: [
            expanded ? (from.panel?.opacity ?? 0) : (from.panel?.opacity ?? 1),
            expanded ? 1 : 0
          ],
          ...(preset === 'summon'
            ? {
                transform: expanded
                  ? [from.panel?.transform ?? 'translateY(10px)', 'translateY(0px)']
                  : [from.panel?.transform ?? 'translateY(0px)', 'translateY(10px)']
              }
            : {})
        },
        {
          duration:
            preset === 'summon'
              ? (timing[expanded ? 'open' : 'close'] / 1000) * (expanded ? 0.55 : 0.4)
              : 0.14,
          delay: expanded && !reversing ? (preset === 'summon' ? 0.095 : 0.06) : 0,
          ease: [0.32, 0.72, 0, 1]
        }
      )
    if (compactElement)
      void motion.play(
        compactElement,
        {
          opacity: [
            expanded ? (from.compact?.opacity ?? 1) : (from.compact?.opacity ?? 0),
            expanded ? 0 : 1
          ]
        },
        {
          duration: (timing[expanded ? 'open' : 'close'] / 1000) * 0.3,
          delay: expanded || reversing ? 0 : (timing.close / 1000) * 0.6
        }
      )
    await wait(timing[expanded ? 'open' : 'close'] + timing.settle)
    if (!valid()) return
    // Async children can grow while the opening frame is pinned. Finish against
    // their current natural bounds before returning to flow, otherwise releasing
    // the original target produces a visible height jump.
    let settled = target
    if (expanded) {
      while (true) {
        const next = box(true)
        if (
          Math.abs(next.height - settled.height) <= 0.5 &&
          Math.abs(next.width - settled.width) <= 0.5
        )
          break
        const current = measureMorphBox(element)
        motion.stop()
        await animateMorphBox(motion, element, current, next, preset, true)
        if (!valid()) return
        settled = next
      }
    }
    return settled
  }
  /** Returns to natural flow, then lets the companion out. */
  async function finishOpening(
    preset: MorphPreset,
    valid: () => boolean,
    hasActions: boolean,
    sideFrame?: Frame
  ) {
    const timing = morphTimings[preset]
    changePhase(hasActions && companionElement ? 'opening-companion' : 'expanded')
    await Promise.resolve()
    if (!valid()) return
    motion.stop()
    motion.restore()
    if (hasActions && companionElement) {
      setCompanionVisible(true)
      changePhase('opening-companion')
      await Promise.resolve()
      if (!valid() || !surface || !companionElement) return
      const main = surface.getBoundingClientRect(),
        side = companionElement.getBoundingClientRect()
      void motion.play(
        companionElement,
        {
          opacity: [sideFrame?.opacity ?? 0, 1],
          transform: [
            sideFrame?.transform ??
              `translate(${main.x - side.x}px,${main.y - side.y}px) scale(${main.width / (side.width || 1)},${main.height / (side.height || 1)})`,
            'none'
          ]
        },
        { duration: 0.2, bounce: 0.06 }
      )
      await wait(timing.companion + timing.settle)
      if (!valid()) return
      motion.stop()
      motion.restore()
    }
    changePhase('expanded')
    untrack(() => props.onExpanded)?.()
  }
  async function transition(expanded: boolean, preset: MorphPreset, hasActions: boolean) {
    const current = ++revision
    const mounting = isFirst
    isFirst = false
    const previousPhase = mounting ? 'collapsed' : untrack(phase)
    const reversing = previousPhase !== 'collapsed' && previousPhase !== 'expanded'
    // Only an interrupted motion has frames to go on from. Settled shapes are known without a read.
    const visual = (element: HTMLElement | undefined) =>
      element && reversing
        ? {
            opacity: Number(getComputedStyle(element).opacity || 1),
            transform: getComputedStyle(element).transform || 'none'
          }
        : undefined
    const panelFrame = visual(panelElement),
      compactFrame = visual(compactElement),
      sideFrame = visual(companionElement)
    const sideWasVisible = untrack(companionVisible)
    compactBox = undefined
    if (!untrack(displayExpanded)) collapsedHeader = headerElement?.offsetHeight ?? 0
    const from =
      surface &&
      !mounting &&
      (untrack(phase) !== 'collapsed' || untrack(hasCollapsed) || untrack(header))
        ? measureMorphBox(surface)
        : undefined
    resizeRevision++
    resizing = false
    cancelWait()
    motion.stop()
    if (surface && from && untrack(prepared))
      motion.pin(surface, {
        width: `${from.width}px`,
        height: `${from.height}px`,
        'border-radius': `${from.radius}px`,
        opacity: `${from.opacity}`,
        transform: from.transform ?? 'none'
      })
    const valid = () => !disposed && current === revision
    const appears = expanded && preset === 'panel' && !untrack(prepared)
    setReshaping(!appears)
    // Let the controlled presence and branch owners mount before measuring their natural bounds.
    if (expanded) {
      setPanelPresent(true)
      setDisplayExpanded(true)
      changePhase('opening-main')
    } else if (previousPhase === 'collapsed' || !untrack(panelPresent)) {
      motion.restore()
      changePhase('collapsed')
      untrack(() => props.onCollapsed)?.()
      return
    }
    await Promise.resolve()
    if (!valid() || !surface) return
    if (mounting) collapsedHeader = headerElement?.offsetHeight ?? 0
    // Absolute flex children otherwise use the container's static position,
    // overlapping the header until they return to flow at the end of the morph.
    if (expanded) setPanelTop(headerElement?.offsetHeight ?? 0)
    if (appears) return appear(valid, hasActions)
    if (!expanded && untrack(() => props.foldOnClose === false && props.visible === false))
      return withdraw(valid)
    if (!expanded && untrack(companionVisible)) {
      changePhase('closing-companion')
      const side = companionElement
      if (side) {
        const mainBounds = surface.getBoundingClientRect(),
          bounds = side.getBoundingClientRect()
        void motion.play(
          side,
          {
            opacity: [sideFrame?.opacity ?? 1, 0],
            transform: [
              sideFrame?.transform ?? 'none',
              `translate(${mainBounds.x - bounds.x}px,${mainBounds.y - bounds.y}px) scale(${mainBounds.width / (bounds.width || 1)},${mainBounds.height / (bounds.height || 1)})`
            ]
          },
          { duration: 0.16, bounce: 0.06 }
        )
      }
      await wait(morphTimings[preset].fold + morphTimings[preset].settle)
      if (!valid()) return
      setCompanionVisible(false)
    }
    if (!expanded) {
      changePhase('closing-main')
      await Promise.resolve()
    }
    if (!valid() || !surface) return
    const settled = await reshape(
      expanded,
      preset,
      valid,
      {
        surface: from && from.width > 0 ? from : undefined,
        panel: panelFrame,
        compact: compactFrame
      },
      reversing
    )
    if (!settled) return
    previousBox = settled
    if (expanded)
      return finishOpening(preset, valid, hasActions, sideWasVisible ? sideFrame : undefined)
    if (!untrack(() => props.keepPanel)) setPanelPresent(false)
    setDisplayExpanded(false)
    // Return to natural flow before releasing the committed main frame.
    await Promise.resolve()
    if (!valid()) return
    motion.stop()
    motion.restore()
    changePhase('collapsed')
    untrack(() => props.onCollapsed)?.()
    if (untrack(() => !hasCollapsed() && !header())) presence.hide()
  }
  // A settled pill records its box so the next label change can spring from it.
  createEffect(
    () => phase() === 'collapsed' && prepared() && presence.stage() === 'present',
    settled => {
      if (settled)
        queueMicrotask(() =>
          untrack(() => {
            if (!disposed && surface && phase() === 'collapsed' && !compactBox)
              compactBox = box(false)
          })
        )
      else compactBox = undefined
    }
  )
  createEffect(
    () => ({
      expanded: props.expanded,
      preset: props.preset ?? 'panel',
      companion: hasCompanion(),
      entered: presence.entered()
    }),
    next => {
      if (next.entered) void untrack(() => transition(next.expanded, next.preset, next.companion))
    }
  )
  onSettled(() => {
    const resized = () =>
      untrack(() => {
        if (disposed || !surface || phase() !== 'expanded') return
        const target = box(true)
        setPanelTop(headerElement?.offsetHeight ?? 0)
        // A live drag (any ResizeHandle inside the panel) follows the pointer 1:1. Springing to each target
        // would move both edges and reflow the content mid-drag; the anchored natural layout keeps one edge fixed.
        if (panelElement?.querySelector('[data-resizing]')) {
          resizeRevision++
          resizing = false
          motion.stop()
          motion.restore()
          previousBox = target
          return
        }
        if (
          previousBox &&
          (Math.abs(target.height - previousBox.height) > 0.5 ||
            Math.abs(target.width - previousBox.width) > 0.5)
        ) {
          const current = ++resizeRevision
          const from = resizing ? measureMorphBox(surface) : previousBox
          motion.stop()
          resizing = true
          void animateMorphBox(motion, surface, from, target, props.preset ?? 'panel', true).then(
            () => {
              if (!disposed && current === resizeRevision && untrack(phase) === 'expanded') {
                resizing = false
                motion.restore()
              }
            }
          )
        }
        previousBox = target
      })
    const compactResized = () =>
      untrack(() => {
        if (
          disposed ||
          !surface ||
          phase() !== 'collapsed' ||
          !prepared() ||
          !presence.present() ||
          presence.stage() !== 'present'
        ) {
          compactBox = undefined
          return
        }
        const target = box(false)
        const from = compactBox
        compactBox = target
        if (
          !from ||
          (Math.abs(from.width - target.width) <= 0.5 &&
            Math.abs(from.height - target.height) <= 0.5)
        )
          return
        const current = ++resizeRevision
        motion.stop()
        void animateMorphBox(
          motion,
          surface,
          { ...from, opacity: 1, lift: 0, transform: undefined },
          { ...target, opacity: 1, lift: 0 },
          'panel',
          true
        ).then(() => {
          if (!disposed && current === resizeRevision && untrack(phase) === 'collapsed')
            motion.restore()
        })
      })
    compactObserver =
      typeof ResizeObserver === 'function' ? new ResizeObserver(compactResized) : undefined
    if (compactElement) compactObserver?.observe(compactElement)
    observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resized) : undefined
    // Text/branch publication precedes the next rendering frame. Start its
    // measured resize here so an already-expanded surface never paints the
    // larger natural box before rewinding to the animation's first frame.
    mutations = typeof MutationObserver === 'function' ? new MutationObserver(resized) : undefined
    watchContent()
    if (panelElement) observer?.observe(panelElement)
    if (headerElement) observer?.observe(headerElement)
    return () => {
      disposed = true
      revision++
      cancelWait()
      observer?.disconnect()
      compactObserver?.disconnect()
      mutations?.disconnect()
      motion.stop()
      motion.restore()
    }
  })
  return (
    <Show when={presence.present()}>
      <div
        class={classes('salp-morph flex min-w-0 items-start gap-1.5 max-sm:flex-col', {
          'items-end': bottom(),
          'justify-center': centered()
        })}
        data-morph-phase={phase()}
        data-morph-presence={presence.stage()}
        inert={props.visible === false}
      >
        <div
          class={classes('min-w-0 shrink-0', { 'flex justify-center': centered() })}
          style={{ width: width() }}
        >
          <div
            ref={element => {
              surface = element
              props.ref?.(element)
            }}
            class={classes(SURFACE, props.class)}
            data-variant="floating"
            data-morph-surface=""
            data-expanded={displayExpanded() ? '' : undefined}
            style={{
              // The animations pin and restore the properties themselves.
              '--morph-width': displayExpanded()
                ? width()
                : props.collapsedWidth
                  ? `${props.collapsedWidth}px`
                  : 'max-content',
              width: 'var(--morph-width)',
              '--morph-radius': displayExpanded()
                ? props.preset === 'summon'
                  ? '16px'
                  : '12px'
                : '20px',
              'border-radius': 'var(--morph-radius)',
              'max-height': props.maxHeight,
              // Not `visibility`: content inherits it, so showing the surface would restyle all of it.
              'clip-path': prepared() ? undefined : 'inset(50%)',
              'transform-origin':
                props.anchor === 'bottom-center'
                  ? 'bottom center'
                  : props.anchor === 'bottom-start'
                    ? 'bottom left'
                    : props.anchor === 'top-center'
                      ? 'top center'
                      : 'top left'
            }}
          >
            <div
              ref={element => {
                if (headerElement && headerElement !== element) observer?.unobserve(headerElement)
                headerElement = element
                observer?.observe(element)
                watchContent()
              }}
              data-morph-header=""
              class="shrink-0"
            >
              {header()}
            </div>
            <div
              ref={element => {
                if (compactElement && compactElement !== element)
                  compactObserver?.unobserve(compactElement)
                compactElement = element
                compactObserver?.observe(element)
              }}
              inert={displayExpanded() || !hasCollapsed()}
              aria-hidden={displayExpanded() || !hasCollapsed() ? 'true' : undefined}
              class={classes('w-max', {
                'invisible absolute': displayExpanded() && !morphing(),
                absolute: morphing(),
                'bottom-0 left-1/2 -translate-x-1/2':
                  morphing() && props.anchor === 'bottom-center',
                'bottom-0 left-0': morphing() && props.anchor === 'bottom-start',
                'left-1/2 -translate-x-1/2': morphing() && props.anchor === 'top-center'
              })}
              style={{
                top: morphing() && !bottom() ? `${collapsedHeader}px` : undefined,
                left: morphing() && props.anchor === 'top-start' ? '0px' : undefined
              }}
            >
              {paintedCollapsed()}
            </div>
            <Show when={panelPresent()}>
              <MorphPanel
                expanded={props.expanded}
                morphing={morphing()}
                folded={phase() === 'collapsed'}
                anchor={props.anchor ?? 'top-start'}
                top={panelTop()}
                width={`calc(${width()} - 2px)`}
                register={element => {
                  panelElement = element
                  observer?.observe(element)
                  watchContent()
                  return () => {
                    observer?.unobserve(element)
                    if (panelElement === element) panelElement = undefined
                    watchContent()
                  }
                }}
              >
                {props.children}
              </MorphPanel>
            </Show>
          </div>
        </div>
        <Show when={hasCompanion()}>
          <div
            class="grid min-w-0 shrink-0 max-sm:w-full!"
            style={{ width: `${props.companionWidth ?? 192}px` }}
            inert={
              !props.expanded ||
              !companionVisible() ||
              phase() === 'opening-main' ||
              phase() === 'closing-companion'
            }
            aria-hidden={!companionVisible() ? 'true' : undefined}
          >
            <aside
              ref={element => {
                companionElement = element
              }}
              class={classes(COMPANION, props.companionClass)}
              data-morph-companion=""
              style={{
                visibility: companionVisible() ? 'visible' : 'hidden',
                'transform-origin': 'top left'
              }}
            >
              {companion()}
            </aside>
          </div>
        </Show>
      </div>
    </Show>
  )
}

function MorphPanel(props: {
  expanded: boolean
  morphing: boolean
  folded: boolean
  anchor: NonNullable<MorphSurfaceProps['anchor']>
  top: number
  width: string
  register: (element: HTMLDivElement) => () => void
  children: JSX.Element
}) {
  let element!: HTMLDivElement
  const content = children(() => props.children)
  const bottom = () => props.anchor === 'bottom-center' || props.anchor === 'bottom-start'
  const centered = () => props.anchor === 'bottom-center' || props.anchor === 'top-center'
  onSettled(() => untrack(() => props.register)(element))
  return (
    <div
      ref={node => {
        element = node
      }}
      data-morph-panel=""
      inert={!props.expanded}
      aria-hidden={!props.expanded ? 'true' : undefined}
      class={classes('flex min-h-0 flex-1 flex-col overflow-hidden', {
        absolute: props.morphing,
        'bottom-0': props.morphing && bottom(),
        'left-1/2 -translate-x-1/2': props.morphing && centered()
      })}
      style={{
        // A panel that stays takes no part in layout while the surface is folded.
        display: props.folded ? 'none' : undefined,
        width: props.width,
        top: props.morphing && !bottom() ? `${props.top}px` : undefined,
        left: props.morphing && !centered() ? '0px' : undefined
      }}
    >
      {content()}
    </div>
  )
}
