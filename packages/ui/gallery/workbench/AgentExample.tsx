import { createSignal, For } from 'solid-js'
import {
  AgentComposerFrame,
  AgentComposerToolbar,
  AgentContextChip,
  AgentContextRow,
  AgentMessage,
  AgentPanel,
  AgentPill,
  AgentPrompt,
  AgentThreadHeader,
  AgentToolRow,
  AgentTranscriptFrame,
  AgentTurn,
  AgentWelcome,
  AgentWorkspace,
  Badge,
  Button,
  Card,
  CollapsibleCard,
  Icon,
  MorphSurface,
  Textarea,
  TextTriggerMenu,
  ToolbarButton,
  ToolbarToggleButton
} from '@salplabs/ui'

/** Public agent parts, including the same review-card and prompt surfaces used in the workbench. */
export function AgentExample() {
  let originSurface: HTMLDivElement | undefined
  const origin = () => {
    const bounds = originSurface?.getBoundingClientRect()
    return bounds ? new DOMRect(bounds.x + bounds.width / 2, bounds.bottom, 0, 0) : undefined
  }
  const [open, setOpen] = createSignal(false)
  const [visible, setVisible] = createSignal(true)
  const [draft, setDraft] = createSignal('')
  const [review, setReview] = createSignal(true)
  const [web, setWeb] = createSignal(false)
  const [starter, setStarter] = createSignal('Add a glowing firefly that spawns at night')
  const [prompt, setPrompt] = createSignal<HTMLTextAreaElement>()
  const [attached, setAttached] = createSignal(['spawn_rules'])
  const files = [
    'BP/entities/firefly.json',
    'RP/entity/firefly.entity.json',
    'BP/spawn_rules/firefly.json'
  ]
  const togglePill = () => {
    setOpen(false)
    setVisible(value => !value)
  }
  return (
    <>
      <Card
        class="col-span-full"
        title="Agent thread"
        description="Harness-style turns, tool rows, and a docked composer from the shared component library."
      >
        <div class="h-[34rem] overflow-hidden rounded-xl border border-[var(--salp-border)]">
          <AgentWorkspace
            header={
              <AgentThreadHeader
                title="Firefly"
                status="Claude Code · Sonnet"
                state={{ label: 'Working', tone: 'accent', busy: true }}
                actions={
                  <Button size="xs" variant="ghost" icon="plus">
                    New thread
                  </Button>
                }
              />
            }
            composer={
              <AgentComposerFrame>
                <AgentContextRow>
                  <AgentContextChip icon="file" label="firefly.json" onRemove={() => {}} />
                  <For each={attached()}>
                    {name => (
                      <AgentContextChip
                        icon="at-sign"
                        label={name}
                        removeLabel={`Remove ${name}`}
                        onRemove={() =>
                          setAttached(current => current.filter(entry => entry !== name))
                        }
                      />
                    )}
                  </For>
                </AgentContextRow>
                <TextTriggerMenu
                  field={prompt()}
                  char="@"
                  label="Attach a file"
                  loadingLabel="Listing files…"
                  emptyLabel="No matching files"
                  // Like a project file listing, results arrive a moment after typing.
                  load={query =>
                    new Promise(resolve =>
                      setTimeout(
                        () =>
                          resolve(
                            files
                              .filter(path => path.toLowerCase().includes(query.toLowerCase()))
                              .map(path => ({ value: path, label: path }))
                          ),
                        400
                      )
                    )
                  }
                  onSelect={path => {
                    const name = path.split('/').pop()!
                    setAttached(current => (current.includes(name) ? current : [...current, name]))
                  }}
                />
                <Textarea
                  appearance="plain"
                  ariaLabel="Example thread prompt"
                  inputRef={setPrompt}
                  value={draft()}
                  onValueChange={setDraft}
                  rows={2}
                  autoResize
                  maxRows={4}
                  placeholder="Describe a feature or a fix · @ to attach a file"
                />
                <AgentComposerToolbar>
                  <Button size="xs" variant="ghost" trailingIcon="chevron-up">
                    Sonnet · Medium
                  </Button>
                  <ToolbarToggleButton
                    label="Web search"
                    icon="globe"
                    pressed={web()}
                    onPressedChange={setWeb}
                    size="xs"
                  />
                  <span class="flex-1" />
                  <ToolbarButton
                    label="Send example message"
                    icon="arrow-up"
                    size="xs"
                    tone="primary"
                    variant="solid"
                    disabled={!draft().trim()}
                    onClick={() => setDraft('')}
                  />
                </AgentComposerToolbar>
              </AgentComposerFrame>
            }
          >
            <div class="min-h-0 flex-1 overflow-auto px-4 py-6">
              <AgentTranscriptFrame>
                <AgentMessage role="user">
                  <AgentPrompt>{starter()}</AgentPrompt>
                </AgentMessage>
                <AgentMessage role="assistant">
                  <AgentTurn
                    actions={
                      <Button variant="ghost" size="xs" icon="copy">
                        Copy
                      </Button>
                    }
                  >
                    <AgentToolRow
                      label="Explored 3 files"
                      icon="telescope"
                      tone="success"
                      defaultOpen
                    >
                      <div class="flex flex-wrap gap-1 font-mono text-2xs">
                        <span>BP/entities/firefly.json</span>
                        <span>RP/entity/firefly.entity.json</span>
                        <span>BP/spawn_rules/firefly.json</span>
                      </div>
                    </AgentToolRow>
                    <AgentToolRow
                      label="firefly.json"
                      icon="file-pen-line"
                      meta={
                        <Button size="xs" variant="link">
                          BP/entities/firefly.json
                        </Button>
                      }
                    />
                    <AgentToolRow label="Build · passed" icon="circle-check" tone="success" />
                    <p class="text-sm leading-relaxed text-[var(--salp-text)]">
                      Added a glowing firefly with swamp spawn rules. Review the changeset when you
                      are ready.
                    </p>
                  </AgentTurn>
                </AgentMessage>
              </AgentTranscriptFrame>
            </div>
          </AgentWorkspace>
        </div>
      </Card>

      <Card
        class="col-span-full md:col-span-1"
        title="Welcome starters"
        description="Empty threads open with the same starter surface the IDE uses."
      >
        <AgentWelcome
          title="What are we building?"
          description="Describe a feature or a fix. Press ⌘I anywhere to ask without leaving your editor."
          starters={[
            'Add a glowing firefly that spawns at night',
            'Review the open file for mistakes',
            'Fix every problem in this project'
          ]}
          onStarter={setStarter}
        />
      </Card>

      <Card
        class="col-span-full md:col-span-1"
        title="Agent pill & panel"
        description="Compact activity, a stable composer, and collapsible changes to review."
        actions={
          <Button
            size="sm"
            variant="outline"
            icon={visible() ? 'eye-off' : 'eye'}
            onClick={togglePill}
          >
            {visible() ? 'Hide agent pill' : 'Show agent pill'}
          </Button>
        }
      >
        <div
          ref={element => {
            originSurface = element
          }}
          class="flex min-h-72 items-end justify-center"
        >
          <MorphSurface
            visible={visible()}
            expanded={visible() && open()}
            preset="summon"
            anchor="bottom-center"
            origin={origin}
            width={672}
            collapsed={
              <AgentPill
                label="3 changes to review"
                shortcuts={['mod', 'I']}
                onClick={() => setOpen(true)}
              />
            }
          >
            <AgentPanel
              ariaLabel="Example agent panel"
              composer={
                <AgentComposerFrame>
                  <Textarea
                    appearance="plain"
                    ariaLabel="Example agent prompt"
                    leading={<Icon name="sparkles" class="text-[var(--salp-accent)]" />}
                    value={draft()}
                    onValueChange={setDraft}
                    rows={1}
                    autoResize
                    maxRows={4}
                    placeholder="Describe a feature or a fix…"
                  />
                  <AgentComposerToolbar>
                    <Button size="xs" variant="ghost" trailingIcon="chevron-up">
                      Sonnet · Medium
                    </Button>
                    <ToolbarToggleButton
                      label="Web search"
                      icon="globe"
                      pressed={web()}
                      onPressedChange={setWeb}
                      size="xs"
                    />
                    <span class="flex-1" />
                    <ToolbarButton
                      label="Send example message"
                      icon="arrow-up"
                      size="xs"
                      tone="primary"
                      variant="solid"
                      disabled={!draft().trim()}
                      onClick={() => setDraft('')}
                    />
                  </AgentComposerToolbar>
                </AgentComposerFrame>
              }
              footer={
                <>
                  <span class="flex-1">Changes stay reviewable in your editors</span>
                  <ToolbarButton
                    label="Minimize agent example"
                    icon="chevron-down"
                    size="xs"
                    onClick={() => setOpen(false)}
                  />
                </>
              }
            >
              <CollapsibleCard
                title="Update fox behavior"
                icon="sparkles"
                density="compact"
                padding="sm"
                open={review()}
                onOpenChange={setReview}
                actions={<Badge label="3 files" size="xs" />}
              >
                <ul class="space-y-2 font-mono text-xs text-[var(--salp-text-muted)]">
                  <li>BP/entities/fox.json</li>
                  <li>RP/entity/fox.entity.json</li>
                  <li>RP/textures/entity/fox.png</li>
                </ul>
              </CollapsibleCard>
            </AgentPanel>
          </MorphSurface>
        </div>
      </Card>
    </>
  )
}
