import { createEffect, createMemo, lazy, Loading, Show, untrack, useContext } from 'solid-js'
import { Button, classes, Empty, hintRef, IconButton, ViewShown } from '@salplabs/ui'
import type { JsonPane } from '../../../app/features/json-form/jsonPane'
import type { NativeFeatureModel } from '../../editor/nativePane'
import { JsonFormSurface } from './JsonFormSurface'
import { JsonSearch } from './JsonSearch'

// Few values have several definitions, so opening a form does not wait for the dialog.
const DefinitionPicker = lazy(() =>
  import('./DefinitionPicker').then(m => ({ default: m.DefinitionPicker }))
)

const BuildSettings = lazy(() =>
  import('./BuildSettings').then(m => ({ default: m.BuildSettings }))
)

/** The form draws itself. Solid only owns the bars around it, so scrolling and typing run none of it. */
export function JsonVisualEditor(props: { model: NativeFeatureModel<JsonPane, unknown> }) {
  const pane = untrack(() => props.model.getSnapshot())
  let root!: HTMLDivElement
  // It stays after the first time, so that it can fade out.
  const hasBuildSettings = createMemo<boolean>(had => !!had || pane.isBuildOpen.value)
  // A hidden tab stays mounted, and its popover would be above the next one, also if it loads late.
  createEffect(useContext(ViewShown), isShown => {
    if (!isShown) pane.isBuildOpen.set(false)
  })
  return (
    <div
      ref={root}
      class="flex h-full min-h-0 min-w-0 flex-col bg-[var(--salp-surface)] text-[var(--salp-text)]"
      data-json-visual-editor
    >
      <Show when={pane.definitions.value.length}>
        <Loading>
          <DefinitionPicker pane={pane} />
        </Loading>
      </Show>
      <Show when={pane.isPhone.value && !pane.isBroken.value}>
        <PhoneHeader pane={pane} />
      </Show>
      <Show when={pane.isBroken.value}>
        <div class="min-h-0 flex-1">
          <Show
            when={pane.isEmpty.value}
            fallback={
              <Empty
                icon="file-warning"
                title={`Syntax error in line ${pane.brokenLine.value}`}
                description="Fix it in the text editor, and the settings come back."
                actions={
                  <Button icon="file-code" onClick={() => pane.openSource()}>
                    Go to line {pane.brokenLine.value}
                  </Button>
                }
              />
            }
          >
            <Empty
              icon="sliders-horizontal"
              title="This file is empty"
              actions={
                <Button
                  icon="plus"
                  tone="primary"
                  variant="solid"
                  disabled={pane.isReadonly.value}
                  onClick={() => pane.begin()}
                >
                  Start
                </Button>
              }
            />
          </Show>
        </div>
      </Show>
      <Show when={pane.searchMode.value && !pane.isBroken.value}>
        <JsonSearch pane={pane} />
      </Show>
      <JsonFormSurface
        json={pane.json}
        label="Settings"
        class={pane.isBroken.value ? 'hidden' : 'flex-1'}
      />
      <Show when={hasBuildSettings()}>
        <Loading>
          <BuildSettings pane={pane} editor={root} />
        </Loading>
      </Show>
      <Show when={!pane.isBroken.value}>
        <Show when={pane.isPhone.value} fallback={<Footer pane={pane} />}>
          <PhoneBar pane={pane} />
        </Show>
      </Show>
    </div>
  )
}

/** What the active row means, so that nobody has to open anything to read it. */
function Footer(props: { pane: JsonPane }) {
  const { pane } = props
  const about = () => pane.json.about.value
  const tone = () => about()?.tone
  // The bar cuts long texts off.
  const fullText = hintRef({
    get content() {
      return about()?.text
    },
    described: true
  })
  return (
    <div class="flex h-7 shrink-0 items-center gap-2 border-t border-[var(--salp-border)] px-3 text-2xs text-[var(--salp-text-muted)]">
      <Show when={about()?.name}>
        <code class="shrink-0 text-[var(--salp-text)]">{about()?.name}</code>
      </Show>
      <span
        ref={fullText}
        class={classes('min-w-0 flex-1 truncate', {
          'text-[var(--salp-danger)]': tone() === 'error',
          'text-[var(--salp-warning)]': tone() === 'warning'
        })}
        role="status"
      >
        {about()?.text || (pane.isWaiting.value ? 'Loading what each setting means…' : '')}
      </span>
    </div>
  )
}

/** Where the user is, and the way back. */
function PhoneHeader(props: { pane: JsonPane }) {
  const { pane } = props
  return (
    <div class="flex h-12 shrink-0 items-center gap-1 border-b border-[var(--salp-border)] px-1">
      <Show when={!pane.page.value.isAtTop || pane.searchMode.value}>
        <IconButton
          size="lg"
          variant="ghost"
          icon="chevron-left"
          label="Back"
          onClick={() => pane.leave()}
        />
      </Show>
      <h2 class="min-w-0 flex-1 truncate px-2 text-base font-semibold text-[var(--salp-text-highlighted)]">
        {pane.searchMode.value ? 'Search' : pane.page.value.title}
      </h2>
    </div>
  )
}

/** What a thumb needs, where it can reach it. Everything else is in the bar of the tab. */
function PhoneBar(props: { pane: JsonPane }) {
  const { pane } = props
  return (
    <div class="shrink-0 border-t border-[var(--salp-border)]">
      <Show when={pane.json.about.value?.text}>
        {text => (
          <p class="line-clamp-2 px-4 pt-2 text-xs leading-4 text-[var(--salp-text-muted)]">
            {text()}
          </p>
        )}
      </Show>
      <div class="flex h-14 items-center justify-around px-2">
        <IconButton
          size="lg"
          variant="ghost"
          icon="undo-2"
          label="Undo"
          disabled={!pane.canUndo.value || pane.isReadonly.value}
          onClick={() => pane.undo()}
        />
        <IconButton
          size="lg"
          variant="ghost"
          icon="redo-2"
          label="Redo"
          disabled={!pane.canRedo.value || pane.isReadonly.value}
          onClick={() => pane.redo()}
        />
        <IconButton
          size="lg"
          variant="solid"
          tone="primary"
          icon="plus"
          label="Add"
          disabled={pane.isReadonly.value}
          onClick={() => pane.run('add')}
        />
        <IconButton
          size="lg"
          variant="ghost"
          icon="hammer"
          label="Build settings"
          tone={pane.transformerProblems().length ? 'danger' : 'default'}
          active={pane.transformers.count > 0}
          disabled={!pane.transformers.state.value}
          aria-expanded={pane.isBuildOpen.value ? 'true' : 'false'}
          data-build-settings
          onClick={() => pane.toggleBuild()}
        />
      </div>
    </div>
  )
}
