import { createMemo, For, Match, Switch } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { GuidedTour, type GuidedTourStep } from '@salpland/ui'
import { guidedTour, type TourBlock, type TourStepSpec } from '~/shared/guidedTours'
import { useWindowModel } from '../windows/useWindowModel'
import type { GuidedToursModel } from '../windows/contracts'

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

function stepView(spec: TourStepSpec, model: GuidedToursModel): GuidedTourStep {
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
      onSelect: () => model.commands.run(action.command)
    }))
  }
}

/** The tour the session has on screen, rendered from the shared tour catalog. */
export function GuidedTours(props: { model: GuidedToursModel }) {
  const state = useWindowModel(() => props.model)
  const definition = createMemo(() => {
    const id = state().tour?.id
    return id ? guidedTour(id) : undefined
  })
  const steps = createMemo(
    () =>
      definition()
        ?.steps(state().environment)
        .map(spec => stepView(spec, props.model)) ?? []
  )
  return (
    <GuidedTour
      open={!!definition() && steps().length > 0}
      label={definition()?.title ?? 'Guided tour'}
      steps={steps()}
      step={state().tour?.step ?? 0}
      onStepChange={step => props.model.commands.setStep(step)}
      onClose={() => props.model.commands.close()}
      doneLabel="Finish"
    />
  )
}
