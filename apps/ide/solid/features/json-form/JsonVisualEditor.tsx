import { createMemo, createSignal, Show, untrack } from 'solid-js'
import { Button, classes, CommandPalette, Empty, IconButton } from '@salpland/ui'
import type { DefinitionChoice, JsonPane } from '../../../app/features/json-form/jsonPane'
import type { NativeFeatureModel } from '../../editor/nativePane'
import { JsonFormSurface } from './JsonFormSurface'
import { JsonTransformers } from './JsonTransformers'

/** The form draws itself. Solid only owns the bars around it, so scrolling and typing run none of it. */
export function JsonVisualEditor(props: { model: NativeFeatureModel<JsonPane, unknown> }) {
  const pane = untrack(() => props.model.getSnapshot())
  const [showsBuild, setShowsBuild] = createSignal(false)
  return (
    <div
      class="flex h-full min-h-0 min-w-0 flex-col bg-[var(--salp-surface)] text-[var(--salp-text)]"
      data-json-visual-editor
    >
      <Show when={pane.definitions.value.length}>
        <DefinitionPicker pane={pane} />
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
      <JsonFormSurface
        json={pane.json}
        label="Settings"
        class={pane.isBroken.value ? 'hidden' : 'flex-1'}
      />
      <Show when={showsBuild() && pane.transformers.state.value}>
        {state => (
          <div class="max-h-[50%] shrink-0 overflow-auto border-t border-[var(--salp-border)] p-2">
            <JsonTransformers
              value={state()}
              comment={pane.transformers.comment}
              issues={pane.transformerProblems()}
              readOnly={pane.isReadonly.value}
              defaultOpen
              onEdit={edit => pane.transformers.edit(edit)}
            />
          </div>
        )}
      </Show>
      <Show when={!pane.isBroken.value}>
        <Show
          when={pane.isPhone.value}
          fallback={
            <Footer
              pane={pane}
              showsBuild={showsBuild()}
              onToggleBuild={() => setShowsBuild(shows => !shows)}
            />
          }
        >
          <PhoneBar
            pane={pane}
            showsBuild={showsBuild()}
            onToggleBuild={() => setShowsBuild(shows => !shows)}
          />
        </Show>
      </Show>
    </div>
  )
}

/** What the active row means, so that nobody has to open anything to read it. */
function Footer(props: { pane: JsonPane; showsBuild: boolean; onToggleBuild(): void }) {
  const { pane } = props
  const about = () => pane.json.about.value
  const tone = () => about()?.tone
  const count = () => pane.transformers.state.value?.comment?.statements.length ?? 0
  return (
    <div class="flex h-7 shrink-0 items-center gap-2 border-t border-[var(--salp-border)] pr-1 pl-3 text-2xs text-[var(--salp-text-muted)]">
      <Show when={about()?.name}>
        <code class="shrink-0 text-[var(--salp-text)]">{about()?.name}</code>
      </Show>
      <span
        class={classes('min-w-0 flex-1 truncate', {
          'text-[var(--salp-danger)]': tone() === 'error',
          'text-[var(--salp-warning)]': tone() === 'warning'
        })}
        title={about()?.text}
        role="status"
      >
        {about()?.text || (pane.isWaiting.value ? 'Loading what each setting means…' : '')}
      </span>
      <Show when={pane.transformers.state.value}>
        <Button
          size="xs"
          variant="ghost"
          icon="wand-sparkles"
          aria-expanded={props.showsBuild ? 'true' : 'false'}
          onClick={() => props.onToggleBuild()}
        >
          {count() ? `Transformers ${count()}` : 'Transformers'}
        </Button>
      </Show>
    </div>
  )
}

/** Where the user is, and the way back. */
function PhoneHeader(props: { pane: JsonPane }) {
  const { pane } = props
  return (
    <div class="flex h-12 shrink-0 items-center gap-1 border-b border-[var(--salp-border)] px-1">
      <Show when={!pane.page.value.isAtTop || pane.shown.value.query}>
        <IconButton
          size="lg"
          variant="ghost"
          icon="chevron-left"
          label="Back"
          onClick={() => pane.leave()}
        />
      </Show>
      <h2 class="min-w-0 flex-1 truncate px-2 text-base font-semibold text-[var(--salp-text-highlighted)]">
        {pane.shown.value.query ? 'Search' : pane.page.value.title}
      </h2>
    </div>
  )
}

/** What a thumb needs, where it can reach it. Everything else is in the bar of the tab. */
function PhoneBar(props: { pane: JsonPane; showsBuild: boolean; onToggleBuild(): void }) {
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
        <Show when={pane.transformers.state.value}>
          <IconButton
            size="lg"
            variant="ghost"
            icon="wand-sparkles"
            label="Transformers"
            aria-expanded={props.showsBuild ? 'true' : 'false'}
            onClick={() => props.onToggleBuild()}
          />
        </Show>
      </div>
    </div>
  )
}

/** Several places where a value is defined. It goes away with the question that it answers. */
function DefinitionPicker(props: { pane: JsonPane }) {
  const [query, setQuery] = createSignal('')
  const [open, setOpen] = createSignal(true)
  const items = createMemo(() => {
    const needle = query().trim().toLowerCase()
    return props.pane.definitions.value
      .map(({ label, description }, index) => ({
        id: String(index),
        label,
        description,
        icon: 'file'
      }))
      .filter(({ label, description = '' }) =>
        `${label} ${description}`.toLowerCase().includes(needle)
      )
  })
  let chosen: DefinitionChoice | undefined
  return (
    <CommandPalette
      open={open()}
      onOpenChange={setOpen}
      title="Go to definition"
      placeholder="Filter definitions"
      query={query()}
      onQueryChange={setQuery}
      items={items()}
      onSelect={id => {
        chosen = props.pane.definitions.now[Number(id)]
      }}
      onAfterClose={() => {
        if (chosen) chosen.open()
        else props.pane.closeDefinitions()
      }}
    />
  )
}
