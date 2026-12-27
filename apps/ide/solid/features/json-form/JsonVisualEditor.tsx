import { createMemo, For, Show } from 'solid-js'
import {
  Badge,
  Button,
  Empty,
  LoadingState,
  SkeletonRows,
  EditorPanelHost,
  ToolbarButton
} from '@salpland/ui'
import { useNativeFeatureModel } from '../../editor/useNativeFeatureModel'
import type { JsonVisualModel } from './contracts'
import { SolidJsonForm } from './SolidJsonForm'
import { FormIssues } from './FormIssues'
import { JsonOutline } from './JsonOutline'
import { JsonTransformers } from './JsonTransformers'

export function JsonVisualEditor(props: { model: JsonVisualModel }) {
  const { state, commands } = useNativeFeatureModel(() => props.model)
  const diagnostics = createMemo(() => new Map(Object.entries(state().diagnostics)))
  let root: HTMLDivElement | undefined,
    header: HTMLDivElement | undefined,
    release: (() => void) | undefined
  // The header scrolls with the rows: a separate, height-capped scroller clipped long transformer cards.
  const leading = () => (
    <Show when={!state().searching}>
      <div
        ref={element => {
          header = element
        }}
        class="px-3 pt-3 pb-2"
      >
        <div class="flex min-w-0 items-center gap-1.5">
          <Show when={state().focus}>
            <ToolbarButton
              size="xs"
              icon="arrow-left"
              label="Back to the parent group"
              tooltip="Back"
              onClick={() => commands().navigate(null)}
            />
          </Show>
          <h2 class="min-w-0 truncate text-sm text-[var(--salp-text-highlighted)]">
            {state().trail.at(-1)?.label}
          </h2>
        </div>
        <Show when={state().focusDescription}>
          <p class="mt-0.5 line-clamp-2 max-w-3xl text-xs leading-5 text-[var(--salp-text-muted)]">
            {state().focusDescription}
          </p>
        </Show>
        <Show when={state().focusIssues.length}>
          <div class="mt-2">
            <FormIssues
              issues={state().focusIssues}
              readOnly={state().readOnly}
              onFix={fix => commands().fix(fix)}
            />
          </div>
        </Show>
        <Show when={!state().focus && state().transformers}>
          {transformers => (
            <div class="mt-3">
              <JsonTransformers
                value={transformers()}
                source={state().source}
                issues={state().transformerIssues}
                readOnly={state().readOnly}
                onEdit={change => commands().editTransformers(change)}
              />
            </div>
          )}
        </Show>
      </div>
    </Show>
  )
  const settings = () => (
    <div class="@container flex min-h-0 min-w-0 flex-1 flex-col">
      <SolidJsonForm
        commandForKey={commands().commandForKey}
        class="min-h-0 flex-1 px-2"
        leading={leading()}
        schema={state().form.schema}
        value={state().form.value}
        rootPointer={state().form.pointer}
        rootLabel={state().scalar ? 'Value' : undefined}
        readOnly={state().readOnly}
        diagnostics={diagnostics()}
        filter={state().form.filter}
        expansion={state().form.expansion}
        selectedPointer={state().form.selectedPointer}
        optionalProperties={state().showAllOptional ? 'inline' : 'menu'}
        showKeys={state().showKeys}
        drillIn={false}
        defaultExpandDepth={4}
        resolveSchema={(pointer, schema) => commands().resolveSchema(pointer, schema)}
        isLoading={pointer => commands().isLoading(pointer)}
        version={state().form.version}
        loadOptions={(pointer, existing) => commands().loadOptions(pointer, existing)}
        codeOptions={(pointer, language) => commands().codeOptions(pointer, language)}
        documentKey={state().documentKey}
        filePath={state().filePath}
        virtual
        floatingAdd={false}
        onEdit={change => commands().edit(change)}
        onGesture={phase => commands().gesture(phase)}
        onNavigate={pointer => commands().navigate(pointer)}
        onRows={rows => commands().observeRows(rows)}
        onExpansionChange={value => commands().expansion(value)}
        onSelectedPointerChange={pointer => commands().select(pointer)}
        ref={handle => {
          release?.()
          release = handle ? commands().attach(handle, header, root) : undefined
        }}
      />
    </div>
  )
  return (
    <div
      ref={element => {
        root = element
      }}
      class="flex h-full min-h-0 flex-col bg-[var(--salp-surface)]"
      data-json-visual-editor
    >
      <Show when={!state().schemaAvailable}>
        <p
          role="status"
          class="border-b border-[var(--salp-divider-color)] px-3 py-1.5 text-2xs text-[var(--salp-text-muted)]"
        >
          Schema help is unavailable without the language server. You can still edit the existing
          values.
        </p>
      </Show>
      <Show when={state().status}>
        <p
          role="status"
          class="border-b border-[var(--salp-divider-color)] px-3 py-1.5 text-2xs text-[var(--salp-warning)]"
        >
          {state().status}
        </p>
      </Show>
      <Show
        when={!state().syntaxError}
        fallback={
          <Empty
            icon="file-warning"
            title="This file has a syntax error"
            description="Fix it in the text editor, then come back."
            actions={
              <>
                <code class="block max-w-md text-xs text-[var(--salp-text-muted)]">
                  {state().syntaxError}
                </code>
                <Button
                  size="sm"
                  icon="file-code"
                  label="Open text editor"
                  onClick={() => commands().openSource()}
                />
              </>
            }
          />
        }
      >
        <Show
          when={!state().loading}
          fallback={
            <LoadingState label="Loading settings" variant="fill">
              <SkeletonRows rows={6} variant="form" class="mx-auto max-w-3xl" />
            </LoadingState>
          }
        >
          <EditorPanelHost
            ariaLabel="Visual Editor panels"
            layout={state().panels}
            commands={commands().panels}
            renderPanel={panel =>
              panel.id === 'outline' ? (
                <JsonOutline
                  value={state().value}
                  focus={state().searching ? '' : state().focus}
                  schemaAt={pointer => commands().schemaAt(pointer)}
                  diagnostics={diagnostics()}
                  showKeys={state().showKeys}
                  onFocus={pointer => commands().focus(pointer)}
                />
              ) : (
                settings()
              )
            }
            renderHeaderBadge={panel =>
              panel.id === 'outline' && state().problemCount ? (
                <Badge label={state().problemCount} size="xs" tone="danger" />
              ) : undefined
            }
            renderHeaderContent={panel =>
              panel.id === 'settings' && !state().searching && state().trail.length > 1 ? (
                <nav class="flex min-w-0 items-center gap-0.5 overflow-hidden" aria-label="Path">
                  <For each={state().trail.slice(0, -1)}>
                    {crumb => (
                      <Button
                        size="xs"
                        variant="ghost"
                        icon="chevron-right"
                        class="max-w-40 truncate font-normal"
                        onClick={() => commands().navigate(crumb.pointer)}
                      >
                        {crumb.label}
                      </Button>
                    )}
                  </For>
                </nav>
              ) : undefined
            }
          />
        </Show>
      </Show>
    </div>
  )
}
