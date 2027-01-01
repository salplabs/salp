import {
  PARTICLE_VALUE_KINDS,
  convertParticleValue,
  particleCurveName,
  particleField,
  particleFieldReads,
  particleKindRefusal,
  writeParticleValue,
  type ParticleReadValue,
  type ParticleValue,
  type ParticleValueKind
} from '@salplabs/editor-particle'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import { Button, NumberScrubField, PropertyRow, ValueKindField } from '@salplabs/ui'
import type { JSX } from '@solidjs/web'
import { createMemo, createSignal, For, Match, Show, Switch as Branch } from 'solid-js'
import { plotParticleExpression } from '../../../app/features/particle/runtime/particleValuePlot'
import { useParticle } from './ParticleContext'
import { ParticleExpression } from './ParticleExpression'
import { useValueProps } from './ParticleFields'
import { ParticlePlot } from './ParticlePlot'

const KIND: Record<ParticleValueKind, { label: string; icon: string }> = {
  fixed: { label: 'Fixed', icon: 'equal' },
  random: { label: 'Random', icon: 'move-horizontal' },
  life: { label: 'Over life', icon: 'trending-up' },
  molang: { label: 'Molang', icon: 'braces' }
}
const AXIS_COLORS: Record<string, string> = {
  X: 'var(--salp-danger)',
  Y: 'var(--salp-success)',
  Z: 'var(--salp-info)'
}

type ParticleValueFieldProps = {
  pointer: string
  /** Defaults to the name the field has everywhere. */
  label?: string
  /** A vector: one row, one kind for all of it. */
  axes?: readonly string[]
  fallback?: number | readonly number[]
  /** Edit one axis of the vector at `pointer`. */
  only?: number
  /** Axes that vary together, so a square sprite stays square. */
  linked?: boolean
  step?: number
  /** More buttons in the strip, before Remove. */
  actions?: JSX.Element
  /** Offers Remove, for optional settings. */
  onRemove?(): void
}

/**
 * One numeric property in any of its kinds: fixed, random, over the particle's
 * life, or Molang. It knows when the game reads the field and refuses kinds
 * that would silently do nothing.
 */
export function ParticleValueField(props: ParticleValueFieldProps) {
  const context = useParticle()
  const studio = context.studio
  const document = studio.document
  const [open, setOpen] = createSignal(false)
  const [split, setSplit] = createSignal(false)
  /** The author asked for the formula of a value that also has a simpler control. */
  const [formula, setFormula] = createSignal(false)

  const field = () => particleField(props.pointer)
  const label = () => props.label ?? field().label
  const vector = () => !!props.axes && props.only === undefined
  /** Index of each part inside the vector, or `null` for a plain value. */
  const indexes = (): (number | null)[] =>
    props.only !== undefined
      ? [props.only]
      : props.axes
        ? props.axes.map((_, index) => index)
        : [null]
  const fallbackAt = (index: number | null) =>
    typeof props.fallback === 'number'
      ? props.fallback
      : ((index === null ? undefined : props.fallback?.[index]) ?? field().fallback)
  const pointerAt = (index: number | null) =>
    index === null ? props.pointer : `${props.pointer}/${index}`
  // Every edit makes a new document; a field only follows its own value.
  const parts = createMemo<ParticleReadValue[]>(
    () => indexes().map(index => document.read(pointerAt(index), fallbackAt(index))),
    { equals: jsonEquals }
  )
  const authored = () => document.value(props.pointer) !== undefined

  /** The kinds in use besides plain numbers; two of them cannot share a row. */
  const kinds = () => [
    ...new Set(
      parts()
        .map(part => part.value.kind)
        .filter(kind => kind !== 'fixed')
    )
  ]
  const kind = (): ParticleValueKind => (formula() ? 'molang' : (kinds()[0] ?? 'fixed'))
  const splitting = () => vector() && (split() || (!formula() && kinds().length > 1))

  function commit(next: readonly (ParticleValue | undefined)[]) {
    if (!next.some(Boolean)) return
    if (props.axes) {
      const values: (ParticleValue | undefined)[] = props.axes.map(() => undefined)
      indexes().forEach((index, at) => {
        values[index!] = next[at]
      })
      const fallback = props.axes.map((_, index) => fallbackAt(index))
      void document.writeValues(props.pointer, values, fallback)
    } else void document.writeValue(props.pointer, next[0]!)
  }
  const commitAt = (at: number, value: ParticleValue) =>
    commit(parts().map((_, index) => (index === at ? value : undefined)))

  /** The formula as the author wrote it, even where a simpler control understands it. */
  function source(value: ParticleValue, index: number | null) {
    if (value.kind === 'molang') return value.source
    const raw = document.value(pointerAt(index))
    return typeof raw === 'string' || typeof raw === 'number' ? raw : writeParticleValue(value)
  }

  function randomSlots() {
    const count = parts().length
    const slots = document.randomSlots(props.pointer, props.linked ? 1 : count)
    return Array.from({ length: count }, (_, at) => slots[at] ?? slots[0]!)
  }
  function changeKind(next: ParticleValueKind) {
    // Every value already is a formula, so the file only changes once it is edited.
    setFormula(next === 'molang')
    if (next === 'molang') return
    const slots = randomSlots()
    commit(
      parts().map((part, at) =>
        part.value.kind === next
          ? undefined
          : convertParticleValue(part.value, next, slots[at]!, fallbackAt(indexes()[at]!))
      )
    )
  }

  /** A part as a pair of ends; a plain number in a mixed row has two equal ends. */
  const ends = (value: ParticleValue): [number, number] =>
    value.kind === 'random'
      ? [value.min, value.max]
      : value.kind === 'life'
        ? [value.from, value.to]
        : value.kind === 'fixed'
          ? [value.value, value.value]
          : [0, 0]
  function setEnd(at: number, end: 0 | 1, number: number) {
    const value = parts()[at]!.value
    const pair = ends(value)
    pair[end] = number
    if (kind() === 'random') {
      // An axis that joins the range follows the random its neighbours use.
      const slot =
        value.kind === 'random'
          ? value.slot
          : props.linked
            ? (parts().flatMap(part =>
                part.value.kind === 'random' ? [part.value.slot] : []
              )[0] ?? null)
            : randomSlots()[at]!
      commitAt(at, { kind: 'random', min: pair[0], max: pair[1], slot })
    } else
      commitAt(
        at,
        value.kind === 'life'
          ? { ...value, from: pair[0], to: pair[1] }
          : { kind: 'life', from: pair[0], to: pair[1], curve: null, vary: null }
      )
  }

  const number = (
    at: number,
    name: string,
    value: () => number,
    apply: (next: number) => void,
    /** Text on the drag handle when the row has no axes. */
    handle?: string
  ) => {
    const axis = () => (props.axes ? props.axes[indexes()[at]!] : undefined)
    return (
      <NumberScrubField
        ariaLabel={[label(), axis(), name].filter(Boolean).join(' ')}
        axis={vector() ? axis() : handle}
        color={vector() ? AXIS_COLORS[axis() ?? ''] : undefined}
        value={value()}
        step={props.step ?? field().step ?? 0.1}
        min={field().min}
        max={field().max}
        unit={vector() ? undefined : field().unit}
        readOnly={context.readOnly()}
        onScrubStart={document.beginGesture}
        onScrubEnd={() => document.endGesture()}
        onValueChange={apply}
        class="min-w-0 flex-1"
      />
    )
  }
  const pairRows = (names: readonly [string, string], handles: readonly [string, string]) => (
    <Show
      when={vector()}
      fallback={
        <div class="flex min-w-0 gap-1.5">
          {number(
            0,
            names[0],
            () => ends(parts()[0]!.value)[0],
            next => setEnd(0, 0, next),
            handles[0]
          )}
          {number(
            0,
            names[1],
            () => ends(parts()[0]!.value)[1],
            next => setEnd(0, 1, next),
            handles[1]
          )}
        </div>
      }
    >
      <For each={[0, 1] as const}>
        {end => (
          <div class="flex min-w-0 items-center gap-1">
            <span class="w-6 shrink-0 text-3xs text-[var(--salp-text-dimmed)]">{handles[end]}</span>
            <For each={parts()} keyed={false}>
              {(part, at) =>
                number(
                  at,
                  names[end],
                  () => ends(part().value)[end],
                  next => setEnd(at, end, next)
                )
              }
            </For>
          </div>
        )}
      </For>
    </Show>
  )

  const leaf = useValueProps(
    () => props.pointer,
    () => label()
  )
  const shape = () => {
    const value = parts()[0]!.value
    return value.kind === 'life' ? value : null
  }
  const plots = createMemo(() => {
    if (field().reads !== 'frame' || field().condition) return null
    const value = parts().find(part => part.value.kind === 'life' || part.value.kind === 'molang')
    if (!value || splitting()) return null
    // Only the change matters here, so the strength each particle has is left out.
    const plain = value.value.kind === 'life' ? { ...value.value, vary: null } : value.value
    const { variables, queries } = studio.previewSettings
    return plotParticleExpression(document.normalized(), String(writeParticleValue(plain)), {
      variables: { ...variables },
      queries: { ...queries },
      lifetime: studio.traces.life()?.lifetime || 1
    })
  })

  const notes = () => {
    // A refusal already says when the field is read.
    const list = particleKindRefusal(field(), 'life') ? [] : [particleFieldReads(field())]
    const via = parts().find(part => part.via)?.via
    if (via) list.push(`Set through v.${via}. Editing it here writes the value into this field.`)
    const slots = parts().flatMap(({ value }) =>
      value.kind === 'random'
        ? [value.slot]
        : value.kind === 'life' && value.vary
          ? [value.vary.slot]
          : []
    )
    if (slots.some(slot => document.sharesRandom(props.pointer, slot)))
      list.push('Another field uses the same random, so the two vary together.')
    if (kind() === 'molang' && !context.readOnly())
      list.push('Choosing another kind replaces the formula. Undo brings it back.')
    return list
  }
  const writes = () => {
    if (!authored()) return null
    return parts()
      .map(part => String(writeParticleValue(part.value)))
      .join(', ')
  }

  return (
    <Show
      when={!splitting()}
      fallback={
        <div role="group" aria-label={label()} class="space-y-1">
          <For each={props.axes ?? []}>
            {(axis, index) => (
              <ParticleValueField
                {...props}
                onRemove={undefined}
                label={`${label()} ${axis}`}
                only={index()}
              />
            )}
          </For>
          <div class="flex justify-end gap-1">
            <Show when={kinds().length < 2}>
              <Button label="Join axes" size="xs" variant="ghost" onClick={() => setSplit(false)} />
            </Show>
            <Show when={props.onRemove && authored()}>
              <Button
                label="Remove"
                size="xs"
                variant="ghost"
                disabled={context.readOnly()}
                onClick={() => props.onRemove?.()}
              />
            </Show>
          </div>
        </div>
      }
    >
      <ValueKindField
        label={label()}
        kind={kind()}
        kinds={PARTICLE_VALUE_KINDS.map(value => ({
          value,
          ...KIND[value],
          refusal: particleKindRefusal(field(), value)
        }))}
        onKindChange={changeKind}
        wide={vector() && kind() !== 'fixed'}
        open={open()}
        onOpenChange={setOpen}
        readOnly={context.readOnly()}
        implied={!authored()}
        error={document.errors[props.pointer] ?? null}
        notes={notes()}
        writes={writes()}
        preview={<ParticlePlot label={label()} points={plots()} />}
        settings={
          <Show when={kind() === 'life' && shape()}>
            {value => (
              <>
                <PropertyRow label="Vary by">
                  <NumberScrubField
                    ariaLabel={`${label()} random strength`}
                    value={Math.round((value().vary?.amount ?? 0) * 100)}
                    unit="%"
                    min={0}
                    max={100}
                    step={5}
                    readOnly={context.readOnly()}
                    onScrubStart={document.beginGesture}
                    onScrubEnd={() => document.endGesture()}
                    onValueChange={percent => {
                      const slots = randomSlots()
                      commit(
                        parts().map((part, at) =>
                          part.value.kind === 'life'
                            ? {
                                ...part.value,
                                vary: percent
                                  ? {
                                      amount: percent / 100,
                                      slot: part.value.vary ? part.value.vary.slot : slots[at]!
                                    }
                                  : null
                              }
                            : undefined
                        )
                      )
                    }}
                    class="min-w-0 flex-1"
                  />
                </PropertyRow>
                <Show when={value().curve}>
                  {curve => (
                    <Button
                      label={`Edit curve ${particleCurveName(curve())}`}
                      icon="spline"
                      size="xs"
                      variant="ghost"
                      onClick={() => studio.showCurve(curve())}
                    />
                  )}
                </Show>
              </>
            )}
          </Show>
        }
        actions={
          <>
            {props.actions}
            <Show when={vector()}>
              <Button label="Split axes" size="xs" variant="ghost" onClick={() => setSplit(true)} />
            </Show>
            <Show when={authored() && props.only === undefined}>
              <Button
                label={props.onRemove ? 'Remove' : 'Use default'}
                size="xs"
                variant="ghost"
                disabled={context.readOnly()}
                onClick={() =>
                  props.onRemove ? props.onRemove() : void document.remove(props.pointer)
                }
              />
            </Show>
          </>
        }
      >
        <Branch>
          <Match when={kind() === 'fixed'}>
            <div class="flex min-w-0 gap-1">
              <For each={parts()} keyed={false}>
                {(part, at) =>
                  number(
                    at,
                    '',
                    () => ends(part().value)[0],
                    value => commitAt(at, { kind: 'fixed', value })
                  )
                }
              </For>
            </div>
          </Match>
          <Match when={kind() === 'random'}>
            {pairRows(['minimum', 'maximum'], ['min', 'max'])}
          </Match>
          <Match when={kind() === 'life'}>
            {pairRows(['at birth', 'at death'], ['from', 'to'])}
          </Match>
          <Match when={kind() === 'molang'}>
            <For each={parts()} keyed={false}>
              {(part, at) => (
                <ParticleExpression
                  {...leaf}
                  label={[label(), props.axes?.[indexes()[at]!]].filter(Boolean).join(' ')}
                  identity={`${leaf.identity}/${indexes()[at] ?? ''}`}
                  axis={vector() ? props.axes?.[at] : undefined}
                  value={source(part().value, indexes()[at] ?? null)}
                  onChange={next =>
                    commitAt(
                      at,
                      typeof next === 'number'
                        ? { kind: 'fixed', value: next }
                        : { kind: 'molang', source: String(next) }
                    )
                  }
                />
              )}
            </For>
          </Match>
        </Branch>
      </ValueKindField>
    </Show>
  )
}
