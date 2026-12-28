import { createMemo, createSignal, For, Show } from 'solid-js'
import {
  Empty,
  Icon,
  SidebarFilterInput,
  ToggleButton,
  ToggleGroup,
  LogViewport,
  TooltipArea,
  classes
} from '@salpland/ui'
import { lspStatusLabel } from '~/utils/languageServiceStatus'
import type { LanguageServiceLogLevel } from '../../app/composables/useLanguageService'
import { useOutput } from './OutputContext'
import { OutputToolbar } from './OutputToolbar'
import { OutputSubbar, outputColumn } from './OutputParts'

const levels = [
  { id: 'error', label: 'Errors', icon: 'circle-x', color: 'text-[var(--salp-danger)]' },
  { id: 'warning', label: 'Warnings', icon: 'triangle-alert', color: 'text-[var(--salp-warning)]' },
  { id: 'info', label: 'Info', icon: 'info', color: 'text-[var(--salp-info)]' }
] as const
export function LanguageOutput() {
  const { state, current, active } = useOutput()
  const language = () => state().language
  const [filter, setFilter] = createSignal('')
  const [hidden, setHidden] = createSignal<ReadonlySet<LanguageServiceLogLevel>>(new Set())
  const entries = createMemo(() => {
    const query = filter().trim().toLowerCase()
    return language().log.filter(
      entry => !hidden().has(entry.level) && (!query || entry.message.toLowerCase().includes(query))
    )
  })
  const counts = createMemo(() => {
    const result = { error: 0, warning: 0, info: 0 }
    for (const entry of language().log) result[entry.level]++
    return result
  })
  return (
    <div class={outputColumn}>
      <OutputToolbar
        id="language"
        actions={[
          {
            id: 'restart',
            label: 'Restart Language Server',
            icon: 'rotate-cw',
            loading: language().status === 'connecting' || language().status === 'recovering',
            run: () => current()?.language.restart(state().revision)
          },
          {
            id: 'report',
            label: 'Copy Diagnostic Report',
            icon: 'clipboard-copy',
            run: () => current()?.language.copyReport(state().revision)
          },
          {
            id: 'clear',
            label: 'Clear Log',
            icon: 'list-x',
            disabled: !language().log.length,
            run: () => current()?.language.clear(state().revision)
          }
        ]}
      />
      <OutputSubbar>
        <span role="status" class="flex items-center gap-1.5 text-[var(--salp-text-highlighted)]">
          <Icon
            name={
              language().status === 'ready'
                ? 'circle-check'
                : language().status === 'error'
                  ? 'circle-x'
                  : 'circle-dashed'
            }
            size={14}
          />
          {lspStatusLabel(language().status)}
        </span>
        <Show when={language().indexing}>
          <span>
            {language().indexing?.label ??
              `Indexing${language().indexing?.percentage == null ? '…' : ` ${language().indexing?.percentage}%`}`}
          </span>
        </Show>
        <Show when={language().error}>
          <TooltipArea
            class="min-w-0 flex-1 truncate text-[var(--salp-danger)]"
            content={language().error ?? undefined}
          >
            {language().error}
          </TooltipArea>
        </Show>
        <span class="flex-1" />
        <ToggleGroup ariaLabel="Log levels">
          <For each={levels}>
            {level => (
              <ToggleButton
                activeAppearance="neutral"
                size="xs"
                aria-label={level.label}
                icon={level.icon}
                iconTone={
                  level.id === 'error' ? 'danger' : level.id === 'warning' ? 'warning' : 'info'
                }
                pressed={!hidden().has(level.id)}
                onPressedChange={() =>
                  setHidden(previous => {
                    const next = new Set(previous)
                    if (next.has(level.id)) next.delete(level.id)
                    else next.add(level.id)
                    return next
                  })
                }
              >
                {counts()[level.id]}
              </ToggleButton>
            )}
          </For>
        </ToggleGroup>
        <div class="w-48 max-w-full">
          <SidebarFilterInput
            label="Filter language log"
            placeholder="Filter log"
            value={filter()}
            onValueChange={setFilter}
            icon="filter"
          />
        </div>
      </OutputSubbar>
      <LogViewport
        active={active('language')}
        ariaLabel="Language server log"
        class="min-h-0 flex-1 overflow-auto py-1 font-mono text-xs select-text [&_*]:select-text"
      >
        <Show
          when={entries().length}
          fallback={
            <Empty
              variant="sidebar"
              compact
              icon="scroll-text"
              title={
                language().log.length
                  ? 'No entries match the filter'
                  : 'No language server events yet'
              }
            />
          }
        >
          <For each={entries()} keyed={entry => entry.id}>
            {entry => (
              <div class="mx-1.5 flex gap-2 rounded-md px-1.5 py-0.5 leading-5 hover:bg-[var(--salp-state-hover)]">
                <time class="shrink-0 text-[var(--salp-text-dimmed)] tabular-nums">
                  {new Date(entry().time).toLocaleTimeString(undefined, { hour12: false })}
                </time>
                <Icon
                  name={levels.find(level => level.id === entry().level)?.icon ?? 'info'}
                  class={classes(
                    'mt-[3px] shrink-0',
                    levels.find(level => level.id === entry().level)?.color
                  )}
                  size={14}
                />
                <span
                  class={classes(
                    'min-w-0 whitespace-pre-wrap break-words',
                    levels.find(level => level.id === entry().level)?.color
                  )}
                >
                  {entry().message}
                </span>
              </div>
            )}
          </For>
        </Show>
      </LogViewport>
    </div>
  )
}
