import { createMemo, createSignal, For, Show } from 'solid-js'
import {
  Empty,
  Icon,
  SidebarFilterInput,
  ToggleButton,
  ToggleGroup,
  LogViewport,
  TooltipArea,
  classes,
  type SidebarAction
} from '@salplabs/ui'
import { lspStatusLabel } from '../languageServiceStatus'
import type { LanguageServiceLogLevel } from '../languageLog'
import { useOutput } from '~/workbench/output/ui/OutputContext'
import { OutputToolbar } from '~/workbench/output/ui/OutputToolbar'
import { OutputSubbar, outputColumn } from '~/workbench/output/ui/OutputParts'

const levels = {
  error: { label: 'Errors', icon: 'circle-x', tone: 'danger', color: 'text-[var(--salp-danger)]' },
  warning: {
    label: 'Warnings',
    icon: 'triangle-alert',
    tone: 'warning',
    color: 'text-[var(--salp-warning)]'
  },
  info: { label: 'Info', icon: 'info', tone: 'info', color: 'text-[var(--salp-info)]' }
} as const
const levelIds = ['error', 'warning', 'info'] as const
const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', hour12: false })
export default function LanguageOutput() {
  const { host, active } = useOutput()
  const { language } = host
  const [filter, setFilter] = createSignal('')
  const [hidden, setHidden] = createSignal<ReadonlySet<LanguageServiceLogLevel>>(new Set())
  const entries = createMemo(() => {
    const query = filter().trim().toLowerCase()
    return language.log.filter(
      entry => !hidden().has(entry.level) && (!query || entry.message.toLowerCase().includes(query))
    )
  })
  const counts = createMemo(() => {
    const result = { error: 0, warning: 0, info: 0 }
    for (const entry of language.log) result[entry.level]++
    return result
  })
  const actions: SidebarAction[] = [
    {
      id: 'restart',
      label: 'Restart Language Server',
      icon: 'rotate-cw',
      get loading() {
        return language.status === 'connecting' || language.status === 'recovering'
      },
      run: () => language.restart()
    },
    {
      id: 'report',
      label: 'Copy Diagnostic Report',
      icon: 'clipboard-copy',
      run: () => language.copyReport()
    },
    {
      id: 'clear',
      label: 'Clear Log',
      icon: 'list-x',
      get disabled() {
        return !language.log.length
      },
      run: () => language.clearLog()
    }
  ]
  return (
    <div class={outputColumn}>
      <OutputToolbar id="language" actions={actions} />
      <OutputSubbar>
        <span role="status" class="flex items-center gap-1.5 text-[var(--salp-text-highlighted)]">
          <Icon
            name={
              language.status === 'ready'
                ? 'circle-check'
                : language.status === 'error'
                  ? 'circle-x'
                  : 'circle-dashed'
            }
            size={14}
          />
          {lspStatusLabel(language.status)}
        </span>
        <Show when={language.indexing}>
          <span>
            {language.indexing?.label ??
              `Indexing${language.indexing?.percentage == null ? '…' : ` ${language.indexing?.percentage}%`}`}
          </span>
        </Show>
        <Show when={language.error}>
          <TooltipArea
            class="min-w-0 flex-1 truncate text-[var(--salp-danger)]"
            content={language.error ?? undefined}
          >
            {language.error}
          </TooltipArea>
        </Show>
        <span class="flex-1" />
        <ToggleGroup ariaLabel="Log levels">
          <For each={levelIds}>
            {id => (
              <ToggleButton
                activeAppearance="neutral"
                size="xs"
                aria-label={levels[id].label}
                icon={levels[id].icon}
                iconTone={levels[id].tone}
                pressed={!hidden().has(id)}
                onPressedChange={() =>
                  setHidden(previous => {
                    const next = new Set(previous)
                    if (!next.delete(id)) next.add(id)
                    return next
                  })
                }
              >
                {counts()[id]}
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
                language.log.length
                  ? 'No entries match the filter'
                  : 'No language server events yet'
              }
            />
          }
        >
          <For each={entries()}>
            {entry => (
              <div class="mx-1.5 flex gap-2 rounded-md px-1.5 py-0.5 leading-5 hover:bg-[var(--salp-state-hover)]">
                <time class="shrink-0 text-[var(--salp-text-dimmed)] tabular-nums">
                  {time.format(entry.time)}
                </time>
                <Icon
                  name={levels[entry.level].icon}
                  class={classes('mt-[3px] shrink-0', levels[entry.level].color)}
                  size={14}
                />
                <span
                  class={classes(
                    'min-w-0 whitespace-pre-wrap break-words',
                    levels[entry.level].color
                  )}
                >
                  {entry.message}
                </span>
              </div>
            )}
          </For>
        </Show>
      </LogViewport>
    </div>
  )
}
