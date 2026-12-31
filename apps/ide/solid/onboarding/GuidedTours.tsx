import { createMemo, For, Match, Switch } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { GuidedTour, type GuidedTourStep } from '@salpland/ui'
import { GUIDED_TOURS } from '~/shared/guidedTours'
import { guidedTourSteps, type TourBlock, type TourStepSpec } from '~/shared/guidedTourSteps'
import type { GuidedTours as Tours } from '../runtime/windows/tours'

type Run = { text: string; kind: 'plain' | 'strong' | 'code' }

/** Splits tour prose into plain text, `**strong**` and `` `code` `` runs. */
export function tourTextRuns(value: string): Run[] {
  const runs: Run[] = []
  const pattern = /\*\*(.+?)\*\*|`([^`]+)`/g
  let last = 0
  for (const match of value.matchAll(pattern)) {
    if (match.index > last) runs.push({ text: value.slice(last, match.index), kind: 'plain' })
    runs.push(
      match[1] !== undefined
        ? { text: match[1], kind: 'strong' }
        : { text: match[2]!, kind: 'code' }
    )
    last = match.index + match[0].length
  }
  if (last < value.length) runs.push({ text: value.slice(last), kind: 'plain' })
  return runs
}

function TourText(props: { text: string }) {
  return (
    <For each={tourTextRuns(props.text)} keyed={false}>
      {run => (
        <Switch fallback={run().text}>
          <Match when={run().kind === 'strong'}>
            <strong class="font-semibold text-[var(--salp-text-highlighted)]">{run().text}</strong>
          </Match>
          <Match when={run().kind === 'code'}>
            <code class="rounded bg-[var(--salp-surface-muted)] px-1 py-px font-mono text-[0.92em] break-words">
              {run().text}
            </code>
          </Match>
        </Switch>
      )}
    </For>
  )
}

function Block(props: { block: TourBlock }): JSX.Element {
  const block = () => props.block
  return (
    <Switch>
      <Match when={block().kind === 'note'}>
        <p class="text-xs leading-5 text-[var(--salp-text-muted)]">
          <TourText text={block().text} />
        </p>
      </Match>
      <Match when={block().kind === 'text'}>
        <p class="leading-5">
          <TourText text={block().text} />
        </p>
      </Match>
    </Switch>
  )
}

function stepView(spec: TourStepSpec, tours: Tours): GuidedTourStep {
  return {
    id: spec.id,
    title: spec.title,
    target: spec.target,
    placement: spec.placement,
    content: (
      <For each={spec.blocks} keyed={false}>
        {block => <Block block={block()} />}
      </For>
    ),
    actions: spec.actions?.map(action => ({
      id: action.id,
      label: action.label,
      icon: action.icon,
      variant: action.primary ? 'primary' : 'secondary',
      then: action.then,
      onSelect: () => tours.run(action.command)
    }))
  }
}

/** The tour the session has on screen, rendered from what `guidedTourSteps.ts` says. */
export function GuidedTours(props: { tours: Tours }) {
  const id = createMemo(() => props.tours.tour()?.id)
  const title = () => GUIDED_TOURS.find(tour => tour.id === id())?.title
  const steps = createMemo(() => {
    const shown = id()
    return shown
      ? guidedTourSteps(shown, props.tours.environment()).map(spec => stepView(spec, props.tours))
      : []
  })
  return (
    <GuidedTour
      open={steps().length > 0}
      label={title() ?? 'Guided tour'}
      steps={steps()}
      step={props.tours.tour()?.step ?? 0}
      onStepChange={step => props.tours.setStep(step)}
      onClose={() => props.tours.close()}
      doneLabel="Finish"
    />
  )
}
