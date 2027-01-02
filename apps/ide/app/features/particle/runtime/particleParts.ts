import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  onCleanup,
  untrack,
  type Accessor
} from '@solidjs/signals'
import {
  copyParticlePreviewSettings,
  inferParticleDuration,
  readParticleEffect,
  type ParticlePreviewSettings
} from '@salplabs/editor-particle'
import {
  BEDROCK_MODEL_UNITS_PER_BLOCK as BLOCK,
  parseParticleDocument
} from '@salplabs/particle-renderer/core'
import type { ParticleBounds, ParticleEffectTrace } from '@salplabs/particle-renderer'
import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'
import { assetPathsMatch } from '~/workbench/preview/assetStore'
import { resolveParticleDocument } from '~/features/shared/particleDocuments'
import type { LinkedFiles } from '~/workbench/editor/linkedFiles'
import { createQuietRevision } from './quietRevision'
import { createParticleStageRun, type FiredEffect, type LocatorTrack } from './particleStageScene'
import { TRACE_LIMIT_SECONDS, particleTraceInput } from './particleTraces'

/** Effects one file can lead to before the list stops; a chain can grow without end. */
const PART_LIMIT = 48

/** One effect of the whole: the open file, or one that its events start. */
export type ParticlePart = {
  /** The file, or the name nothing answers to. */
  id: string
  /** `null` when the project and the game have no such effect. */
  path: string | null
  name: string
  depth: number
  /** The event that starts it, in the effect above it. */
  event: string | null
  /** Whether it always starts where the open file's emitter is. */
  atEmitter: boolean
}

/** When and where a linked effect runs, from its first start. */
type ParticlePartRun = FiredEffect & {
  /** Seconds worth showing. */
  length: number
}

type Node = ParticlePart & { source: Record<string, unknown> }
/** An event of one effect that starts another, which may be itself. */
type Link = { from: string; to: string; reference: string }
type Point = [number, number, number]

/** The space between two corners, grown by another such space. */
const spread = (box: ParticleBounds, by: ParticleBounds): ParticleBounds => ({
  min: box.min.map((value, axis) => value + by.min[axis]!) as Point,
  max: box.max.map((value, axis) => value + by.max[axis]!) as Point
})
/** The space both take together. */
export const covering = (left: ParticleBounds | null, right: ParticleBounds | null) =>
  !left || !right
    ? (left ?? right)
    : {
        min: left.min.map((value, axis) => Math.min(value, right.min[axis]!)) as Point,
        max: left.max.map((value, axis) => Math.max(value, right.max[axis]!)) as Point
      }

/**
 * Everything the effect consists of. A Bedrock file describes one emitter, so
 * an explosion is several files whose events start each other: this finds
 * them, and works out when each one first plays.
 */
export function createParticleParts(options: {
  context: Accessor<ParticlePreviewContext | null>
  path: () => string
  source: Accessor<Record<string, unknown> | null>
  links: () => Pick<LinkedFiles, 'open' | 'opened' | 'flush'> | null
  settings: ParticlePreviewSettings
  locator: Accessor<LocatorTrack | null>
  /** The open file's own run, with the starts of the effects it leads to. */
  trace: Accessor<ParticleEffectTrace | null>
}) {
  const [parts, setParts] = createSignal<readonly ParticlePart[]>([])
  const linked = createMemo(() => parts().length > 1)
  /** Linked effects left out on the stage; a solo leaves out everything else. */
  const [muted, setMuted] = createStore<Record<string, boolean>>({})
  const [solo, setSolo] = createSignal<string | null>(null)
  const isShown = (path: string) => {
    // An edit can unlink the soloed or muted effect, and with it the button to undo that.
    if (!linked()) return true
    const alone = solo()
    return alone !== null && parts().some(entry => entry.path === alone)
      ? alone === path
      : !muted[path]
  }

  const [runs, setRuns] = createSignal<Readonly<Record<string, ParticlePartRun>>>({})
  const [covered, setCovered] = createSignal<ParticleBounds | null>(null)
  /** When the last linked effect is over; looping ones do not count. */
  const [lastEnd, setLastEnd] = createSignal(0)
  /** Whether the bounds cover all linked effects that could be found. */
  const [settled, setSettled] = createSignal(false)
  const revision = createQuietRevision(options.context)
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  /** The unsaved text of a linked effect being edited here, by path. */
  const edited = (path: string) =>
    options
      .links()
      ?.opened()
      .find(document => document.sourcePaths?.some(source => assetPathsMatch(source, path)))?.parsed
      .value as Record<string, unknown> | null | undefined

  /** The effects below one, depth first, each file once. */
  async function follow(context: ParticlePreviewContext, root: Node) {
    const found = [root]
    const links: Link[] = []
    async function visit(parent: Node) {
      const effect = readParticleEffect(parent.source)
      const references = new Set<string>()
      for (const event of effect.events)
        for (const action of event.actions)
          if (action.kind === 'particle' && action.effect.trim()) references.add(action.effect)
      if (!references.size || found.length >= PART_LIMIT) return
      const documents = new Map(
        await Promise.all(
          Array.from(references, async reference => {
            const document = await resolveParticleDocument(
              { ...context, ...context.entities },
              reference,
              parent.path ?? undefined
            )
            return [reference, document] as const
          })
        )
      )
      for (const event of effect.events)
        for (const action of event.actions) {
          if (action.kind !== 'particle' || found.length >= PART_LIMIT) continue
          const reference = action.effect
          if (!reference.trim()) continue
          const document = documents.get(reference)
          const id = document?.path ?? reference
          if (!links.some(link => link.from === parent.id && link.reference === reference))
            links.push({ from: parent.id, to: id, reference })
          if (found.some(node => node.id === id)) continue
          const node: Node = {
            id,
            path: document?.path ?? null,
            name: reference.replace(/^[^:]+:/, ''),
            depth: parent.depth + 1,
            event: event.name,
            atEmitter:
              parent.atEmitter &&
              event.triggers.every(trigger => trigger.owner === 'emitter') &&
              event.triggers.length > 0,
            source: (document && untrack(() => edited(document.path))) ?? document?.source ?? {}
          }
          found.push(node)
          if (document) await visit(node)
        }
    }
    await visit(root)
    return { found, links }
  }

  /** Simulate each linked effect once, from the first time anything starts it. */
  async function time(
    nodes: readonly Node[],
    links: readonly Link[],
    root: ParticleEffectTrace,
    current: () => boolean
  ) {
    const [{ Group }, { traceParticleEffect }] = await Promise.all([
      import('~/workbench/preview/scenePrimitives'),
      import('@salplabs/particle-renderer')
    ])
    const settings = untrack(() => copyParticlePreviewSettings(options.settings))
    const locator = options.locator()
    const result: Record<string, ParticlePartRun> = {}
    const boxes: Record<string, ParticleBounds> = {}
    const lasts: Record<string, number> = {}
    const entries = nodes.map(node => ({ node, starts: [] as FiredEffect[] }))
    const start = (parent: string, trace: ParticleEffectTrace, at: number) => {
      for (const link of links)
        if (link.from === parent)
          for (const firing of trace.firings)
            if (firing.effect === link.reference)
              entries
                .find(entry => entry.node.id === link.to)
                ?.starts.push({ start: at + firing.at, event: firing.event })
      for (const entry of entries) entry.starts.sort((left, right) => left.start - right.start)
    }
    start(nodes[0]!.id, root, 0)
    const waiting = new Set(entries.slice(1).filter(entry => entry.node.path !== null))
    // Nothing starts an effect before itself, so the earliest waiting start is final.
    for (;;) {
      let next: (typeof entries)[number] | null = null
      for (const entry of waiting)
        if (entry.starts[0] && (!next || entry.starts[0].start < next.starts[0]!.start))
          next = entry
      if (!next) break
      waiting.delete(next)
      const { node } = next
      const fired = next.starts[0]!
      const document = { path: node.path!, source: node.source }
      const config = parseParticleDocument(document)
      const duration = inferParticleDuration(config)
      const trace = await traceParticleEffect(
        particleTraceInput({
          document,
          config,
          run: createParticleStageRun(settings, locator),
          anchor: new Group(),
          fired,
          duration: Math.min(TRACE_LIMIT_SECONDS, duration + 1),
          isCurrent: current
        })
      )
      if (!current()) return null
      const over = trace.lives.reduce((last, life) => Math.max(last, life.diedAt ?? Infinity), 0)
      result[node.id] = { ...fired, length: Number.isFinite(over) && over > 0 ? over : duration }
      if (trace.bounds) boxes[node.id] = trace.bounds
      if (config.lifetimeMode !== 'looping' && Number.isFinite(over)) lasts[node.id] = over
      start(node.id, trace, fired.start)
    }
    let bounds: ParticleBounds | null = null
    let end = 0
    for (const { node, starts } of entries) {
      if (node.id in lasts) end = Math.max(end, starts.at(-1)!.start + lasts[node.id]!)
      const box = boxes[node.id]
      if (!box) continue
      // Later starts cover the same room, moved to where they happen.
      const origin = starts[0]!.event.position ?? [0, 0, 0]
      const moves: ParticleBounds = { min: [0, 0, 0], max: [0, 0, 0] }
      for (const { event } of starts)
        for (const [axis, value] of (event.position ?? origin).entries()) {
          const away = (value - origin[axis]!) * BLOCK
          moves.min[axis] = Math.min(moves.min[axis]!, away)
          moves.max[axis] = Math.max(moves.max[axis]!, away)
        }
      bounds = covering(bounds, spread(box, moves))
    }
    return { runs: result, bounds, end }
  }

  async function update() {
    const token = ++generation
    const current = () => token === generation
    const context = options.context()
    const source = options.source()
    const path = options.path()
    const root: Node = {
      id: path,
      path,
      name: '',
      depth: 0,
      event: null,
      atEmitter: true,
      source: source ?? {}
    }
    try {
      const effect = source && readParticleEffect(source)
      const { found, links } =
        context && effect?.chains.length
          ? await follow(context, root)
          : { found: [root], links: [] }
      if (!current()) return
      const next = found.map(({ source: _, ...part }) => part)
      if (JSON.stringify(next) !== JSON.stringify(untrack(parts))) setParts(next)
      const trace = options.trace()
      const timed = found.length > 1 && trace ? await time(found, links, trace, current) : null
      if (!current()) return
      setRuns(timed?.runs ?? {})
      setCovered(timed?.bounds ?? null)
      setLastEnd(timed?.end ?? 0)
      setSettled(!!source && (found.length === 1 || !!trace))
    } catch {
      if (current()) setSettled(true)
      // The stage reports what is wrong with the effect; keep the last list.
    }
  }

  createEffect(
    () => {
      return [
        options.context(),
        revision(),
        options.path(),
        options.source(),
        options.trace(),
        ...(options
          .links()
          ?.opened()
          .map(document => document.parsed.value) ?? [])
      ] as const
    },
    () => {
      if (timer) clearTimeout(timer)
      setSettled(false)
      timer = setTimeout(() => {
        timer = null
        void untrack(update)
      }, 60)
    }
  )
  onCleanup(() => {
    generation++
    if (timer) clearTimeout(timer)
  })

  return {
    /** The open file first, then what it starts; empty until it was read. */
    list: parts,
    /** Whether the effect consists of more than its own file. */
    linked,
    muted: (path: string) => !!muted[path],
    setMuted: (path: string, value: boolean) =>
      setMuted(draft => {
        draft[path] = value
      }),
    solo,
    setSolo,
    isShown,
    run: (id: string): ParticlePartRun | null => runs()[id] ?? null,
    bounds: covered,
    settled,
    lastEnd
  }
}
