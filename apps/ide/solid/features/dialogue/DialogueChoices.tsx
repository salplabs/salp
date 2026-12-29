import {
  Button,
  CollapsibleCard,
  Combobox,
  Input,
  InspectorSection,
  SegmentedControl,
  Select,
  StringListEditor,
  ToolbarButton,
  classes
} from '@salpland/ui'
import { createMemo, createSignal, For, Show } from 'solid-js'
import type { createDialogueStudio } from '../../../app/features/dialogue/runtime/createDialogueStudio'
import { mergeCommandDraft } from '../../../app/features/dialogue/runtime/dialogueRows'
import { RichTextField } from './RichTextField'

export type DialogueController = ReturnType<typeof createDialogueStudio>
const MAX_CHOICES = 6
const MODES = [
  { value: 'close', label: 'Close', icon: 'x' },
  { value: 'commands', label: 'Commands', icon: 'terminal' },
  { value: 'url', label: 'Link', icon: 'external-link' }
] as const

export function DialogueChoices(props: { api: DialogueController; readOnly?: boolean }) {
  const api = props.api
  const count = () => api.selectedScene()?.buttons?.length ?? 0
  return (
    <>
      <InspectorSection
        label="Choices"
        icon="list"
        meta={`${count()} / ${MAX_CHOICES}`}
        actions={
          <Button
            label="Add choice"
            icon="plus"
            size="xs"
            variant="soft"
            tone="primary"
            disabled={props.readOnly || count() >= MAX_CHOICES}
            onClick={() => api.addButton()}
          />
        }
      >
        <Show when={!count()}>
          <p class="rounded-md border border-dashed border-[var(--salp-border)] px-3 py-3 text-center text-2xs text-[var(--salp-text-muted)]">
            No choices: players can only close this scene.
          </p>
        </Show>
        <For each={api.selectedScene()?.buttons ?? []} keyed={false}>
          {(button, index) => (
            <section
              class={classes(
                'space-y-2 rounded-lg border bg-[var(--salp-surface-muted)]/25 p-2 transition-colors',
                api.selectedDiagnosticButton[0]() === index
                  ? 'border-[var(--salp-warning)]/60 ring-1 ring-[var(--salp-warning)]/40'
                  : 'border-[var(--salp-border)]'
              )}
              aria-label={`Choice ${index + 1}`}
            >
              <div class="flex items-center gap-1">
                <span class="flex size-5 shrink-0 items-center justify-center rounded-md bg-[var(--salp-accent)]/15 font-mono text-3xs font-semibold text-[var(--salp-accent)]">
                  {String.fromCharCode(65 + index)}
                </span>
                <span class="me-auto text-2xs font-medium text-[var(--salp-text-muted)]">{`Choice ${index + 1}`}</span>
                <ToolbarButton
                  label="Move choice up"
                  icon="chevron-up"
                  size="xs"
                  disabled={props.readOnly || index === 0}
                  onClick={() => api.moveButton(index, -1)}
                />
                <ToolbarButton
                  label="Move choice down"
                  icon="chevron-down"
                  size="xs"
                  disabled={props.readOnly || index === count() - 1}
                  onClick={() => api.moveButton(index, 1)}
                />
                <ToolbarButton
                  label="Duplicate choice"
                  icon="copy"
                  size="xs"
                  disabled={props.readOnly || count() >= MAX_CHOICES}
                  onClick={() => api.duplicateButton(index)}
                />
                <ToolbarButton
                  label="Remove choice"
                  icon="trash-2"
                  size="xs"
                  disabled={props.readOnly}
                  onClick={() => api.removeButton(index)}
                />
              </div>
              <RichTextField
                label="Choice label"
                placeholder="What the player says"
                value={button().name}
                langKeys={api.langKeySuggestions()}
                readOnly={props.readOnly}
                onChange={(value, change) => api.setButtonField(index, 'name', value, change)}
                onRich={() => api.setButtonField(index, 'name', api.asRichText(button().name))}
                onPlain={() =>
                  api.requestPlainText({ scope: 'button', buttonIndex: index, field: 'name' })
                }
              />
              <SegmentedControl
                label="Choice action"
                value={api.buttonMode(button())}
                options={MODES}
                disabled={props.readOnly}
                class="w-full [&>button]:flex-1"
                onValueChange={value => api.setButtonActionMode(index, value)}
              />
              <Show when={api.buttonMode(button()) === 'url'}>
                <RichTextField
                  label="URL"
                  placeholder="https://…"
                  value={button().url}
                  langKeys={api.langKeySuggestions()}
                  readOnly={props.readOnly}
                  onChange={(value, change) => api.setButtonField(index, 'url', value, change)}
                  onRich={() => api.setButtonField(index, 'url', api.asRichText(button().url))}
                  onPlain={() =>
                    api.requestPlainText({ scope: 'button', buttonIndex: index, field: 'url' })
                  }
                />
              </Show>
              <Show when={api.buttonMode(button()) === 'commands'}>
                <div class="flex items-center gap-1.5 rounded-md bg-[var(--salp-surface)] p-1.5">
                  <span class="shrink-0 text-2xs text-[var(--salp-text-muted)]">Goes to</span>
                  <TargetScene api={api} index={index} readOnly={props.readOnly} />
                  <Show when={api.buttonTransition(index)}>
                    {transition => (
                      <ToolbarButton
                        label={`Open scene ${transition().target}`}
                        tooltip="Open scene"
                        icon="arrow-right"
                        size="xs"
                        disabled={!api.hasTarget(transition().target)}
                        onClick={() => api.previewButton(index)}
                      />
                    )}
                  </Show>
                </div>
                <Show when={api.buttonStructuredCommands()[index]}>
                  {command => (
                    <CollapsibleCard
                      title="Scene link details"
                      ariaLabel="Scene link details"
                      density="compact"
                      defaultOpen={false}
                    >
                      <div class="space-y-1.5">
                        <p class="text-3xs leading-4 text-[var(--salp-text-muted)]">
                          Runs as the NPC: <code class="font-mono text-[var(--salp-text)]">@s</code>{' '}
                          is the NPC and{' '}
                          <code class="font-mono text-[var(--salp-text)]">@initiator</code> the
                          player.
                        </p>
                        <SegmentedControl
                          label="Dialogue command"
                          value={command().action}
                          options={[
                            { value: 'open', label: 'Open' },
                            { value: 'change', label: 'Change' }
                          ]}
                          disabled={props.readOnly}
                          onValueChange={value =>
                            api.updateButtonCommandField(index, 'action', value)
                          }
                        />
                        <div class="grid grid-cols-2 gap-1">
                          <Input
                            ariaLabel="NPC selector"
                            placeholder="@s"
                            size="xs"
                            value={command().npc}
                            readOnly={props.readOnly}
                            onValueChange={value =>
                              api.updateButtonCommandField(index, 'npc', value)
                            }
                          />
                          <Input
                            ariaLabel="Player selector"
                            placeholder="@initiator"
                            size="xs"
                            value={command().player}
                            readOnly={props.readOnly}
                            onValueChange={value =>
                              api.updateButtonCommandField(index, 'player', value)
                            }
                          />
                        </div>
                      </div>
                    </CollapsibleCard>
                  )}
                </Show>
                <StringListEditor
                  draftOwner={api.selectedRows()?.buttons[index]?.id}
                  rowIds={api.selectedRows()?.buttons[index]?.commands}
                  onDiscardDraft={api.notifyDraftLoss}
                  draftContext={api.selectedRows()?.tag}
                  mergeDraft={mergeCommandDraft}
                  itemLabel="Command"
                  addLabel="Add command"
                  placeholder="/say Hello"
                  monospace
                  value={button().commands ?? []}
                  readOnly={props.readOnly}
                  onValueChange={(commands, change) =>
                    api.updateButton(
                      index,
                      value => {
                        value.commands = [...commands]
                      },
                      change
                    )
                  }
                />
              </Show>
            </section>
          )}
        </For>
      </InspectorSection>
      <InspectorSection
        label="Lifecycle commands"
        icon="terminal"
        collapsible
        defaultOpen={
          !!(
            api.selectedScene()?.on_open_commands?.length ||
            api.selectedScene()?.on_close_commands?.length
          )
        }
      >
        <SegmentedControl
          label="Scene commands"
          value={api.commandTab[0]()}
          options={[
            {
              value: 'open',
              label: `On open${api.selectedScene()?.on_open_commands?.length ? ` · ${api.selectedScene()!.on_open_commands!.length}` : ''}`
            },
            {
              value: 'close',
              label: `On close${api.selectedScene()?.on_close_commands?.length ? ` · ${api.selectedScene()!.on_close_commands!.length}` : ''}`
            }
          ]}
          onValueChange={value => {
            api.commandTab[1](value)
          }}
        />
        <StringListEditor
          draftOwner={api.selectedRows()?.id}
          rowIds={api.selectedRows()?.[api.commandTab[0]()]}
          onDiscardDraft={api.notifyDraftLoss}
          draftContext={api.selectedRows()?.tag}
          mergeDraft={mergeCommandDraft}
          itemLabel={api.commandTab[0]() === 'open' ? 'On open command' : 'On close command'}
          addLabel="Add command"
          trimEnd
          placeholder="/tag @initiator add met_guide"
          monospace
          emptyText={
            api.commandTab[0]() === 'open'
              ? 'Nothing runs when this scene opens.'
              : 'Nothing runs when this scene closes.'
          }
          value={
            (api.commandTab[0]() === 'open'
              ? api.selectedScene()?.on_open_commands
              : api.selectedScene()?.on_close_commands) ?? []
          }
          readOnly={props.readOnly}
          onValueChange={(value, change) => api.updateCommands(api.commandTab[0](), value, change)}
        />
      </InspectorSection>
    </>
  )
}

/** A closed picker only needs the selected label. The SDK indexes every option it receives. */
function TargetScene(props: { api: DialogueController; index: number; readOnly?: boolean }) {
  const [open, setOpen] = createSignal(false)
  const target = createMemo(() => props.api.buttonTransition(props.index)?.target ?? null)
  const [query, setQuery] = createSignal(() => target() ?? '')
  const change = (value: string | null) => {
    if (value) props.api.updateButtonCommandTarget(props.index, value)
  }
  const options = createMemo(
    () => {
      if (open()) return props.api.sceneTargetItems()
      const value = target()
      return value && props.api.hasTarget(value) ? [{ label: value, value }] : []
    },
    { equals: false }
  )
  return (
    <Show
      when={props.api.scenes().length > 100}
      fallback={
        <Select
          ariaLabel="Target scene"
          size="xs"
          class="min-w-0 flex-1"
          placeholder="Stays in this scene"
          value={target()}
          options={props.api.sceneTargetItems()}
          disabled={props.readOnly}
          onValueChange={change}
        />
      }
    >
      <Combobox
        ariaLabel="Target scene"
        size="xs"
        class="min-w-0 flex-1"
        placeholder="Stays in this scene"
        value={target()}
        options={options()}
        query={query()}
        onQueryChange={setQuery}
        virtualization={{ rowHeight: 32 }}
        onOpenChange={next => {
          setOpen(next)
          if (!next) setQuery(target() ?? '')
        }}
        disabled={props.readOnly}
        onValueChange={change}
      />
    </Show>
  )
}
