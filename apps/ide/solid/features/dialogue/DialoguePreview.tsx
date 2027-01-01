import {
  Badge,
  Icon,
  Input,
  IssueList,
  MinecraftText,
  ToolbarButton,
  ViewportBar,
  ViewportBarDivider,
  ViewportSlot,
  classes
} from '@salplabs/ui'
import { createSignal, For, Show } from 'solid-js'
import type { DialogueButton } from '../../../app/features/dialogue/model'
import type { DialogueController } from './DialogueChoices'

/** The NPC dialogue screen as players see it; choices follow scene links so writers can walk a conversation. */
export function DialoguePreview(props: { api: DialogueController }) {
  const api = props.api
  const [trail, setTrail] = createSignal<string[]>([])
  const sceneIndex = (tag: string) => api.scenes().findIndex(scene => scene.scene_tag === tag)
  const choose = (index: number) => {
    const target = api.buttonTransition(index)?.target
    const current = api.selectedScene()?.scene_tag
    if (target && current !== undefined && sceneIndex(target) >= 0)
      setTrail(previous => [...previous.slice(-11), current])
    api.previewButton(index)
  }
  const back = () => {
    const previous = trail().at(-1)
    if (previous === undefined) return
    setTrail(trail().slice(0, -1))
    const index = sceneIndex(previous)
    if (index >= 0) api.selectedSceneIndex[1](index)
  }
  const restart = () => {
    setTrail([])
    api.selectedSceneIndex[1](0)
  }
  const outcome = (button: DialogueButton, index: number) => {
    const transition = api.buttonTransition(index)
    if (transition)
      return {
        icon: sceneIndex(transition.target) >= 0 ? 'corner-down-right' : 'circle-alert',
        label: transition.target,
        missing: sceneIndex(transition.target) < 0
      }
    if (button.url !== undefined)
      return { icon: 'external-link', label: 'Opens link', missing: false }
    if (button.commands?.length)
      return {
        icon: 'terminal',
        label: `${button.commands.length} command${button.commands.length === 1 ? '' : 's'}`,
        missing: false
      }
    return { icon: 'x', label: 'Closes', missing: false }
  }
  const sceneIssues = () =>
    api.selectedSceneDiagnostics().map((diagnostic, index) => ({
      id: `${index}:${diagnostic.message}`,
      severity: diagnostic.severity,
      message: diagnostic.message,
      location: api.diagnosticLocation(diagnostic),
      onSelect: () => api.selectDiagnostic(diagnostic)
    }))
  return (
    <div class="relative flex min-h-0 flex-1 flex-col">
      <ViewportSlot position="top-start">
        <ViewportBar ariaLabel="Preview navigation">
          <ToolbarButton
            label="Back to previous scene"
            icon="arrow-left"
            size="xs"
            disabled={!trail().length}
            onClick={back}
          />
          <ToolbarButton
            label="Restart from the first scene"
            tooltip="Restart"
            icon="rotate-ccw"
            size="xs"
            disabled={!api.scenes().length}
            onClick={restart}
          />
          <Show when={trail().length}>
            <ViewportBarDivider />
            <span
              class="flex min-w-0 max-w-64 items-center gap-1 truncate px-1 text-2xs text-[var(--salp-text-muted)]"
              aria-label="Visited scenes"
            >
              <For each={trail().slice(-3)} keyed={false}>
                {tag => (
                  <>
                    <span class="truncate">{tag()}</span>
                    <Icon name="chevron-right" size="xs" class="shrink-0" />
                  </>
                )}
              </For>
              <span class="truncate font-medium text-[var(--salp-text)]">
                {api.selectedScene()?.scene_tag}
              </span>
            </span>
          </Show>
        </ViewportBar>
      </ViewportSlot>
      <ViewportSlot position="top-end">
        <ViewportBar ariaLabel="Preview context" role="group">
          <Icon name="user-round" size="sm" class="ml-1 text-[var(--salp-text-muted)]" />
          <Input
            ariaLabel="Preview initiator"
            placeholder="Player"
            size="xs"
            class="w-28"
            value={api.previewInitiator[0]()}
            onValueChange={value => api.previewInitiator[1](value)}
          />
          <Badge
            size="xs"
            variant="outline"
            label={api.previewLocale() || 'en_US'}
            aria-label={`Preview locale ${api.previewLocale() || 'en_US'}`}
          />
        </ViewportBar>
      </ViewportSlot>
      <main class="@container min-h-0 flex-1 overflow-auto bg-[radial-gradient(ellipse_at_50%_0%,color-mix(in_srgb,var(--salp-accent)_10%,transparent),transparent_60%),linear-gradient(to_bottom,#3f6f3a33,transparent_40%)] px-4 pb-6 pt-16 outline-none">
        <Show
          when={api.selectedScene()}
          fallback={
            <div class="flex h-full flex-col items-center justify-center gap-3 text-center text-[var(--salp-text-muted)]">
              <Icon name="messages-square" class="size-10 opacity-40" />
              <p class="text-sm">Create a scene to start writing.</p>
            </div>
          }
        >
          {scene => (
            <div class="mx-auto flex max-w-3xl flex-col gap-3">
              <section
                aria-label="Dialogue preview"
                class="overflow-hidden rounded-sm border-2 border-[#0c0c0d] bg-[#313233] text-[#ffffff] shadow-[0_18px_40px_-16px_rgb(0_0_0/0.7),inset_0_2px_0_#5a5b5c]"
              >
                <header class="flex items-center gap-2 border-b-2 border-[#0c0c0d] bg-[#48494a] px-4 py-2 shadow-[inset_0_2px_0_#6d6e70]">
                  <MinecraftText
                    text={api.selectedName()}
                    class="min-w-0 flex-1 truncate text-base font-semibold tracking-wide [text-shadow:2px_2px_0_#3e3e3e]"
                  />
                  <span
                    class="flex size-6 items-center justify-center rounded-sm border-2 border-[#0c0c0d] bg-[#d0d1d4] text-[#1e1e1f] shadow-[inset_0_-3px_0_#58585a]"
                    aria-hidden="true"
                  >
                    <Icon name="x" size="xs" />
                  </span>
                </header>
                <div class="grid grid-cols-[minmax(0,1fr)] gap-4 p-3 @lg:grid-cols-[9rem_minmax(0,1fr)] @lg:p-4">
                  <div
                    class="hidden flex-col items-center justify-center gap-2 rounded-sm border-2 border-[#0c0c0d] bg-[linear-gradient(to_bottom,#1d1d1e,#2b2b2c)] p-3 @lg:flex"
                    aria-hidden="true"
                  >
                    <div class="flex size-20 items-center justify-center rounded-sm bg-[#3a3b3c] shadow-[inset_0_0_0_2px_#0c0c0d]">
                      <Icon name="user-round" class="size-10 text-[#a6a7aa]" />
                    </div>
                    <span class="text-3xs uppercase tracking-[0.2em] text-[#a6a7aa]">NPC</span>
                  </div>
                  <div class="flex min-w-0 flex-col gap-3">
                    <div class="min-h-24 rounded-sm border-2 border-[#0c0c0d] bg-[#1e1e1f] px-4 py-3 shadow-[inset_0_2px_0_#000]">
                      <MinecraftText
                        text={api.selectedText()}
                        class="whitespace-pre-wrap text-base leading-7 [text-shadow:1px_1px_0_#2a2a2a]"
                      />
                    </div>
                    <Show
                      when={scene().buttons?.length}
                      fallback={
                        <p class="rounded-sm border-2 border-dashed border-[#58585a] px-3 py-2 text-center text-xs text-[#a6a7aa]">
                          No choices: the player can only close this dialogue.
                        </p>
                      }
                    >
                      <div
                        class="grid grid-cols-[minmax(0,1fr)] gap-2"
                        role="group"
                        aria-label="Choices"
                      >
                        <For each={scene().buttons ?? []} keyed={false}>
                          {(button, index) => (
                            <button
                              type="button"
                              class="group flex min-h-10 w-full items-center gap-3 rounded-sm border-2 border-[#0c0c0d] bg-[#d0d1d4] px-3 py-1.5 text-start text-[#1e1e1f] shadow-[inset_0_-4px_0_#58585a,inset_0_2px_0_#ececed] outline-none transition-colors hover:bg-[#b1b2b5] focus-visible:ring-2 focus-visible:ring-[var(--salp-accent)] active:translate-y-px active:shadow-[inset_0_-2px_0_#58585a]"
                              onClick={() => choose(index)}
                            >
                              <span class="flex size-5 shrink-0 items-center justify-center rounded-sm bg-[#1e1e1f]/10 font-mono text-2xs font-bold">
                                {String.fromCharCode(65 + index)}
                              </span>
                              <MinecraftText
                                text={
                                  api.renderDialogueText(button().name, api.previewContext()) ||
                                  `Choice ${index + 1}`
                                }
                                base="#1e1e1f"
                                class="min-w-0 flex-1 truncate text-sm font-semibold"
                              />
                              <span
                                class={classes(
                                  'hidden max-w-[45%] shrink-0 items-center gap-1 truncate text-3xs font-medium @sm:flex',
                                  outcome(button(), index).missing
                                    ? 'text-[#a8261b]'
                                    : 'text-[#4c4c4f]'
                                )}
                              >
                                <Icon
                                  name={outcome(button(), index).icon}
                                  size="xs"
                                  class="shrink-0"
                                />
                                <span class="truncate">{outcome(button(), index).label}</span>
                              </span>
                            </button>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                </div>
              </section>
              <p class="text-center text-2xs text-[var(--salp-text-muted)]">
                Choices follow their scene links, so you can play through the conversation here.
              </p>
              <IssueList ariaLabel="Scene problems" items={sceneIssues()} />
            </div>
          )}
        </Show>
      </main>
    </div>
  )
}
