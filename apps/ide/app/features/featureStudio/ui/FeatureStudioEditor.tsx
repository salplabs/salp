/**
 * Create Feature: browse the project's and Minecraft's features by kind,
 * configure a copy of one with a live preview, then see what was created.
 * The view model owns the state; these components only show it.
 */
import { createSignal, Match, onSettled, Switch as SwitchCase, untrack } from 'solid-js'
import { ConfirmationDialog } from '@salplabs/ui'
import { BrowseView } from './BrowseView'
import { ConfigureView } from './ConfigureView'
import { createFeatureStudio } from '../createFeatureStudio'
import { enteredIn } from '../featureDraft'
import type { FeatureStudioPaneModel } from '../featureStudioPane'
import { KindRail } from './KindRail'
import { SuccessView } from './SuccessView'

/** Below this tab width kinds show as icons with tooltips; the rail's width follows. */
const WIDE = 42 * 16
/**
 * Where focus lands when the tab is focused, first match wins: Configure's
 * first field, the card Configure was opened from, the search field, then
 * whatever the view offers (Success).
 */
const FOCUS_TARGETS = [
  '[data-feature-identity] input',
  '[data-feature-return] [role="option"][tabindex="0"]',
  '[data-feature-search]',
  'input, [role="option"][tabindex="0"], button'
]

export function FeatureStudioEditor(props: { model: FeatureStudioPaneModel }) {
  const studio = createFeatureStudio(untrack(() => props.model.studio))
  const [compact, setCompact] = createSignal(true)
  let root: HTMLDivElement | undefined
  onSettled(() => {
    if (!root) return
    const measure = () => setCompact(root!.clientWidth < WIDE)
    if (typeof ResizeObserver === 'undefined') {
      measure()
      return
    }
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    return () => observer.disconnect()
  })
  // The workbench asks before closing a tab with a draft, and focuses it like an editor.
  onSettled(() =>
    untrack(() => props.model).connect({
      hasPendingEdits: () => untrack(studio.dirty),
      inputNow: () => JSON.stringify(enteredIn(untrack(studio.draft))),
      focusEditor: () => {
        const main = root?.querySelector('main')
        if (!main) return
        for (const selector of FOCUS_TARGETS) {
          const target = main.querySelector<HTMLElement>(selector)
          if (target) return target.focus()
        }
      }
    })
  )
  return (
    // Sized by the tab, not the window, so split views and phones get the narrow layout.
    <div
      ref={element => {
        root = element
      }}
      class="flex h-full min-h-0 bg-[var(--salp-surface)]"
      data-feature-studio
    >
      <KindRail studio={studio} compact={compact()} />
      <main class="@container/main flex min-w-0 flex-1 flex-col" aria-label="Create Feature">
        <SwitchCase>
          <Match when={studio.view.phase === 'success' && studio.view.created}>
            {created => <SuccessView studio={studio} created={created()} />}
          </Match>
          <Match when={studio.view.phase === 'configure' && studio.draft()}>
            {draft => <ConfigureView studio={studio} base={draft().base} />}
          </Match>
          <Match when={true}>
            <BrowseView studio={studio} />
          </Match>
        </SwitchCase>
      </main>
      <ConfirmationDialog
        ticket={
          studio.view.overwrite
            ? {
                id: studio.view.overwrite.serial,
                title: 'Replace existing files?',
                description: `${studio.view.overwrite.plan.conflicts.join(', ')} already ${studio.view.overwrite.plan.conflicts.length === 1 ? 'exists' : 'exist'} and will be replaced. Files with unsaved changes are never replaced.`,
                confirmLabel: 'Replace',
                danger: true
              }
            : null
        }
        pending={studio.busy()}
        onResolve={(_id, confirmed) => void studio.act.settleOverwrite(confirmed)}
      />
      <ConfirmationDialog
        ticket={
          studio.view.discard
            ? {
                id: studio.view.discard.serial,
                title: 'Discard this draft?',
                description: 'What you typed is lost. Nothing was written to the project.',
                confirmLabel: 'Discard',
                danger: true
              }
            : null
        }
        onResolve={(_id, confirmed) => studio.act.settleDiscard(confirmed)}
      />
    </div>
  )
}
