import { Icon } from '@salplabs/ui'
import { For } from 'solid-js'
import type { EffectFiring } from '../../../app/features/shared/effectFirings'

/** The clip keyframes and controller states that fire an effect, each a way to it. */
export function FiredByList(props: {
  label: string
  firings: readonly EffectFiring[]
  onPick(firing: EffectFiring): void
}) {
  return (
    <ul aria-label={props.label} class="m-0 flex list-none flex-col gap-px p-0">
      <For each={props.firings}>
        {firing => (
          <li>
            <button
              type="button"
              class="flex w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-start text-2xs hover:bg-[var(--salp-state-hover)]"
              onClick={() => props.onPick(firing)}
            >
              <Icon
                name={firing.from === 'clip' ? 'film' : 'workflow'}
                size="xs"
                class="shrink-0 text-[var(--salp-text-dimmed)]"
              />
              <span class="min-w-0 flex-1 truncate font-mono">{firing.name}</span>
              <span class="shrink-0 font-mono text-[var(--salp-text-muted)] tabular-nums">
                {[
                  firing.from === 'clip' ? `${firing.time.toFixed(2)}s` : firing.state,
                  firing.locator && `at ${firing.locator}`
                ]
                  .filter(Boolean)
                  .join(' ')}
              </span>
            </button>
          </li>
        )}
      </For>
    </ul>
  )
}
