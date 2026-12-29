import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  For,
  isPending,
  Loading,
  refresh,
  Show,
  untrack
} from 'solid-js'
import {
  Alert,
  Button,
  CHORD_SEPARATOR,
  Empty,
  Icon,
  Input,
  keyboardCombo,
  LoadingState,
  SettingGroup,
  SettingRow,
  ShortcutAddButton,
  ShortcutChip,
  ToolbarToggleButton,
  classes
} from '@salpland/ui'
import type { Settings } from '../runtime/windows/settings'
import type { KeybindDraft, SettingsAction } from './contracts'

/** Recording into the search field filters by shortcut instead of saving one. */
const SEARCH = Symbol('search')

/** The shortcut being recorded: `index` replaces an existing one, undefined adds one. */
type Target = { id: string; index?: number }

/** Whether a shortcut is exactly `keys`, or a chord that starts with them. */
const matchesKeys = (parts: readonly string[], keys: string) =>
  parts.join(' ') === keys || startsChord(parts, keys)
const startsChord = (parts: readonly string[], keys: string) =>
  parts.join(' ').startsWith(`${keys} ${CHORD_SEPARATOR} `)

const isBare = (event: KeyboardEvent) =>
  !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey

/** Lazy feature reads live in Solid's async graph; changing pages supersedes stale answers. */
export function KeybindingSettings(props: {
  page: string
  keybinds: Settings['keybinds']
  filter?: string
}) {
  const [recording, setRecording] = createSignal<Target | typeof SEARCH | null>(null)
  const [draft, setDraft] = createSignal<KeybindDraft | null>(null)
  /** Key events can arrive before Solid flushes; read the latest draft from here. */
  let latest: KeybindDraft | null = null
  const show = (next: KeybindDraft | null) => {
    latest = next
    setDraft(next)
  }
  const [query, setQuery] = createSignal('')
  /** Shortcut, or first stroke of one, recorded into the search field; typing clears it. */
  const [keyFilter, setKeyFilter] = createSignal<string | null>(null)
  const search = (value: string) => {
    setKeyFilter(null)
    setQuery(value)
  }
  createEffect(
    createMemo(() => props.filter ?? ''),
    search
  )
  const [revision, setRevision] = createSignal(0)
  const page = createMemo(() => {
    revision()
    const id = props.page
    return untrack(() => props.keybinds.load(id))
  })
  const stop = () => {
    setRecording(null)
    show(null)
  }
  const changed = () => {
    stop()
    setRevision(value => value + 1)
  }
  createEffect(
    createMemo(() => props.page),
    stop
  )
  /** The loaded actions, for key events that must not wait on the page. */
  let loaded: readonly SettingsAction[] = []
  /** Matches action names and shortcut keys, so "⌘ K", "⌘K S" or "save" all work. */
  const visible = createMemo(() => {
    const actions = page().actions
    loaded = actions
    const keys = keyFilter()
    if (keys !== null)
      return actions.filter(action => action.shortcuts.some(parts => matchesKeys(parts, keys)))
    const terms = query().toLowerCase().split(/\s+/).filter(Boolean)
    if (!terms.length) return actions
    return actions.filter(action => {
      const shortcuts = action.shortcuts
        .map(parts => `${parts.join(' ')} ${parts.join('')} ${keyboardCombo(parts).label}`)
        .join(' ')
      const haystack = `${action.label} ${action.category ?? ''} ${shortcuts}`.toLowerCase()
      return terms.every(term => haystack.includes(term))
    })
  })
  const save = (target: Target) => {
    const bind = latest?.bind
    if (bind && props.keybinds.capture(target.id, bind, target.index)) changed()
  }
  /**
   * Like VS Code, recording previews held modifiers live and keeps the finished shortcut on
   * screen with its conflicts until Enter saves it or Escape cancels. A second stroke turns
   * it into a chord and a third starts over.
   */
  createEffect(recording, target => {
    if (target === null) return
    const record = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const current = latest
      if (event.type === 'keydown' && isBare(event) && event.key === 'Escape') return stop()
      if (event.type === 'keydown' && isBare(event) && event.key === 'Enter' && current?.bind)
        return target === SEARCH ? stop() : save(target)
      // Releasing keys after a full shortcut keeps it on screen.
      if (event.repeat || (event.type === 'keyup' && current?.complete)) return
      const value = props.keybinds.draft(
        event,
        target === SEARCH ? undefined : target.id,
        current?.bind?.second ? undefined : current?.bind
      )
      if (target === SEARCH && value.complete) {
        const keys = value.keys.join(' ')
        setQuery(keys)
        setKeyFilter(keys)
        // Keep listening only while a second stroke could narrow the results.
        if (!loaded.some(action => action.shortcuts.some(parts => startsChord(parts, keys))))
          return stop()
      }
      show(value)
    }
    /** Clicking anywhere outside the recording row cancels, like leaving a text field. */
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('[data-keybind-recording]')))
        stop()
    }
    window.addEventListener('keydown', record, true)
    window.addEventListener('keyup', record, true)
    window.addEventListener('pointerdown', dismiss, true)
    return () => {
      window.removeEventListener('keydown', record, true)
      window.removeEventListener('keyup', record, true)
      window.removeEventListener('pointerdown', dismiss, true)
    }
  })
  const isRecording = (id: string, index?: number) => {
    const target = recording()
    return target !== null && target !== SEARCH && target.id === id && target.index === index
  }
  const toggle = (target: Target | typeof SEARCH) => {
    const current = recording()
    const same =
      target === SEARCH
        ? current === SEARCH
        : current !== SEARCH && current?.id === target.id && current.index === target.index
    stop()
    if (!same) setRecording(target)
  }
  const hint = () => {
    const value = draft()
    if (value?.problem) return value.problem
    if (value?.complete)
      return value.bind?.second
        ? 'Enter to save, Escape to cancel.'
        : 'Enter to save, or press a second key for a chord. Escape cancels.'
    return 'Hold modifiers, then press a key. Escape cancels.'
  }
  const pressed = () => draft()?.keys ?? []
  const capture = (id: string, index?: number) =>
    isRecording(id, index) ? { keys: pressed(), complete: draft()?.complete ?? false } : undefined
  /** Each shortcut is one chip; the dashed slot after them adds or records a new one. */
  const Shortcuts = (row: { action: SettingsAction }) => (
    <div class="flex flex-wrap items-center justify-end gap-1.5">
      <For each={row.action.shortcuts}>
        {(parts, index) => (
          <ShortcutChip
            keys={parts}
            label={`Change ${parts.join(' ')} for ${row.action.label}`}
            capture={capture(row.action.id, index())}
            onEdit={() => toggle({ id: row.action.id, index: index() })}
            removeLabel={`Remove ${parts.join(' ')} from ${row.action.label}`}
            onRemove={() => {
              props.keybinds.remove(row.action.id, index())
              changed()
            }}
          />
        )}
      </For>
      <ShortcutAddButton
        label={`Add shortcut for ${row.action.label}`}
        text={row.action.shortcuts.length ? undefined : 'Add shortcut'}
        capture={capture(row.action.id)}
        onClick={() => toggle({ id: row.action.id })}
      />
    </div>
  )
  return (
    <Errored
      fallback={(error, retry) => (
        <div class="space-y-3">
          <Alert tone="danger" title="Could not load keybindings" description={String(error())} />
          <Button
            variant="soft"
            onClick={() => {
              retry()
              void refresh(page)
            }}
          >
            Retry
          </Button>
        </div>
      )}
    >
      <div class="space-y-4">
        <div
          class="flex max-w-sm items-center gap-1"
          data-keybind-recording={recording() === SEARCH ? '' : undefined}
        >
          <Input
            size="sm"
            ariaLabel="Search keybindings"
            placeholder={
              recording() === SEARCH
                ? 'Press a shortcut to find it…'
                : 'Search by command or shortcut…'
            }
            value={recording() === SEARCH ? pressed().join(' ') : query()}
            onValueChange={value => {
              stop()
              search(value)
            }}
            leading={<Icon name="search" />}
            class="min-w-0 flex-1"
          />
          <ToolbarToggleButton
            icon="keyboard"
            size="xs"
            label="Search by pressing a shortcut"
            tooltip="Record keys"
            pressed={recording() === SEARCH}
            onPressedChange={() => toggle(SEARCH)}
          />
        </div>
        <Loading fallback={<LoadingState label="Loading feature keybindings…" />}>
          <Show
            when={visible().length}
            fallback={
              <Empty
                variant="inline"
                title={query() ? 'No matching shortcuts' : 'No shortcuts on this page'}
              />
            }
          >
            <SettingGroup aria-busy={isPending(page) ? 'true' : undefined}>
              <For each={visible()}>
                {action => {
                  const active = () => {
                    const target = recording()
                    return target !== null && target !== SEARCH && target.id === action.id
                  }
                  const conflicts = () => (active() ? (draft()?.conflicts ?? []) : [])
                  return (
                    <SettingRow
                      label={action.label}
                      query={query()}
                      modified={action.modified}
                      onReset={() => {
                        props.keybinds.reset(action.id)
                        changed()
                      }}
                      class="py-2"
                    >
                      <div
                        class="flex flex-col items-end gap-1.5"
                        data-keybind-recording={active() ? '' : undefined}
                      >
                        <Shortcuts action={action} />
                        <Show when={active()}>
                          <div class="flex items-center gap-2">
                            <p
                              role="status"
                              class={classes(
                                'max-w-xs text-end text-2xs',
                                draft()?.problem || conflicts().length
                                  ? 'text-[var(--salp-warning)]'
                                  : 'text-[var(--salp-text-muted)]'
                              )}
                            >
                              <Show when={conflicts().length} fallback={hint()}>
                                Also used by {conflicts().join(', ')}. Enter to save anyway.
                              </Show>
                            </p>
                            <Button
                              variant="ghost"
                              size="xs"
                              aria-label={`Cancel recording for ${action.label}`}
                              onClick={stop}
                            >
                              Cancel
                            </Button>
                            <Button
                              variant="soft"
                              tone="primary"
                              size="xs"
                              disabled={!draft()?.bind}
                              onClick={() => {
                                const target = recording()
                                if (target && target !== SEARCH) save(target)
                              }}
                            >
                              Save
                            </Button>
                          </div>
                        </Show>
                      </div>
                    </SettingRow>
                  )
                }}
              </For>
            </SettingGroup>
          </Show>
        </Loading>
      </div>
    </Errored>
  )
}
