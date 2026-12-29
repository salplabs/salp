import { Combobox, Icon, prefersReducedMotion } from '@salpland/ui'
import { For, Show, createEffect, createSignal, onCleanup, untrack } from 'solid-js'
import {
  createParticleGallery,
  type ParticleGallery
} from '../../../app/features/particle/runtime/particleGallery'
import {
  PARTICLE_TEMPLATES,
  type ParticleStudioTemplate
} from '../../../app/features/particle/particleStudioData'
import { previewReleaseRevision } from '../../../app/shared/preview/previewReleaseRevision'
import { useParticle } from './ParticleContext'

const TONES: Record<string, string> = {
  'text-primary': 'text-[var(--salp-accent)]',
  'text-info': 'text-[var(--salp-info)]',
  'text-success': 'text-[var(--salp-success)]',
  'text-warning': 'text-[var(--salp-warning)]',
  'text-error': 'text-[var(--salp-danger)]',
  'text-muted': 'text-[var(--salp-text-muted)]'
}

/** Start from an effect that already works: a playing example, or one of the game's own. */
export function ParticleStart() {
  const context = useParticle()
  const studio = context.studio
  const gallery = createParticleGallery({ still: prefersReducedMotion() })
  onCleanup(gallery.dispose)
  const busy = () => context.readOnly() || studio.assets.applying[0]()
  const started = (applied: boolean) => applied && studio.show('recipe')
  return (
    <div class="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      <p class="text-2xs leading-relaxed text-[var(--salp-text-muted)]">
        Pick an effect, then change it in the Recipe. One undo brings back what this file had.
      </p>
      <VanillaEffects
        disabled={busy()}
        onPick={async path => started(await studio.assets.copyEffect(path))}
      />
      <div
        ref={gallery.mount}
        class="relative isolate grid grid-cols-2 gap-2 has-[:disabled]:[&>canvas]:opacity-50"
        role="list"
        aria-label="Templates"
      >
        <For each={PARTICLE_TEMPLATES}>
          {template => (
            <div role="listitem" class="min-w-0">
              <button
                type="button"
                class="flex w-full min-w-0 flex-col overflow-hidden rounded-lg border border-[var(--salp-border)] text-start hover:border-[var(--salp-accent)]/50 hover:bg-[var(--salp-state-hover)] disabled:opacity-50"
                aria-label={template.label}
                aria-description={template.description}
                disabled={busy()}
                onClick={async () => started(await studio.assets.applyTemplate(template))}
              >
                <Example template={template} gallery={gallery} />
                <span class="flex w-full min-w-0 flex-col gap-0.5 p-2">
                  <span class="truncate text-xs font-medium text-[var(--salp-text-highlighted)]">
                    {template.label}
                  </span>
                  <span class="text-3xs text-[var(--salp-text-muted)]">{template.description}</span>
                </span>
              </button>
            </div>
          )}
        </For>
      </div>
    </div>
  )
}

/** The template playing, or its icon until it does. */
function Example(props: { template: ParticleStudioTemplate; gallery: ParticleGallery }) {
  const [drawn, setDrawn] = createSignal(false)
  let stop: (() => void) | undefined
  onCleanup(() => stop?.())
  return (
    <span
      class="relative flex aspect-[8/5] w-full items-center justify-center bg-[var(--salp-graph-canvas)]"
      aria-hidden="true"
    >
      <Show when={!drawn()}>
        <Icon
          name={props.template.icon.replace(/^i-lucide-/, '')}
          class={TONES[props.template.tone] ?? TONES['text-muted']}
        />
      </Show>
      <canvas
        class="absolute inset-0 h-full w-full"
        ref={canvas => {
          stop = untrack(() => props.gallery.show(props.template, canvas, () => setDrawn(true)))
        }}
      />
    </span>
  )
}

/** Every effect the game ships, once a vanilla release is there to read. */
function VanillaEffects(props: { disabled: boolean; onPick: (path: string) => void }) {
  const studio = useParticle().studio
  const [options, setOptions] = createSignal<{ label: string; value: string }[] | null>(null)
  const [query, setQuery] = createSignal('')
  // The list is the release's own, so installing one fills it; without one the examples below still work.
  createEffect(previewReleaseRevision, () => {
    let alive = true
    void untrack(() => studio.assets.vanillaEffects()).then(
      found => alive && setOptions(found),
      () => {}
    )
    return () => {
      alive = false
    }
  })
  return (
    <Show when={options()?.length}>
      <Combobox
        size="xs"
        class="w-full"
        label="Copy a vanilla effect"
        placeholder="Search the game's effects"
        options={options() ?? []}
        value={null}
        query={query()}
        disabled={props.disabled}
        onQueryChange={setQuery}
        onValueChange={path => path && props.onPick(path)}
      />
    </Show>
  )
}
