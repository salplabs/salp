import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch
} from 'solid-js'
import type { SidebarWindowElement } from '@salpland/ui/window-model'
import {
  Button,
  ConfirmationDialog,
  Empty,
  Kbd,
  Select,
  SettingGroup,
  SettingRow,
  SettingsPageHeader,
  SidebarWindow
} from '@salpland/ui'
import type { EditorDefaultRow, SettingsField, SettingsModel, SettingsSection } from './contracts'
import { SettingFieldRow } from './SettingsFields'
import { ThemeSettings } from './ThemeSettings'
import { KeybindingSettings } from './KeybindingSettings'
import { ReloadSettingRow } from './ReloadSettings'
import { ServerSettings } from './ServerSettings'
import { ProfileSettings } from './ProfileSettings'
import { UpdateStatusRow, UpdateVersionRow } from './UpdateSettings'
import { DownloadsLinkRow, StorageSettings, VanillaInstalledRow } from './VanillaSettings'
import { EditorDefaultSettingRow, WorkflowPicker } from './EditorDefaultSettings'
import {
  groupBySection,
  isModified,
  MODIFIED_FILTER,
  RELOAD_SETTING,
  SERVER_RELOAD_SETTING,
  searchSettings,
  settingsEntries,
  type SettingsEntry
} from './settingsIndex'

const MODIFIED = 'modified'
const KEYBINDS = 'keybinds'
const HIGHLIGHT_MS = 1800

type ResetTicket = { id: string; title: string; description: string; ids: string[] }

export function SettingsWindow(props: { model: SettingsModel }) {
  const state = () => props.model.state
  const commands = () => props.model.commands
  const [selected, setSelected] = createSignal('appearance')
  const [query, setQuery] = createSignal('')
  const [keybindFilter, setKeybindFilter] = createSignal('')
  const [highlighted, setHighlighted] = createSignal<string | null>(null)
  const [resetTicket, setResetTicket] = createSignal<ResetTicket | null>(null)
  let content: HTMLDivElement | undefined
  let highlightTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(highlightTimer))
  /** Scrolls to a setting's row, focuses it and briefly highlights it. */
  const mark = (id: string | null) => {
    clearTimeout(highlightTimer)
    setHighlighted(id)
    if (id === null) return
    highlightTimer = setTimeout(() => {
      const row = content?.querySelector<HTMLElement>(`[data-setting="${CSS.escape(id)}"]`)
      row?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      row
        ?.querySelector<HTMLElement>('input, button, [tabindex="0"]')
        ?.focus({ preventScroll: true })
      highlightTimer = setTimeout(() => setHighlighted(null), HIGHLIGHT_MS)
    }, 30)
  }
  createEffect(
    createMemo(() => ({ open: state().open, target: state().initialSection }), {
      equals: (before, next) => before.open === next.open && before.target === next.target
    }),
    ({ open, target }) => {
      if (!open) return
      const [section, setting] = (target ?? 'appearance').split('#')
      setSelected(section!)
      mark(setting ?? null)
      setQuery('')
      setKeybindFilter('')
    }
  )

  const sections = () => state().sections
  const sectionOf = (id: string) => sections().find(section => section.id === id)
  const EDITOR_DEFAULT = 'editor-default-'
  const entries = createMemo(() => [
    ...settingsEntries(state().fields, sections()).filter(
      entry => entry.id !== RELOAD_SETTING || state().reloadPolicy
    ),
    ...(state().editorDefaults ?? [])
      .filter(() => !!sectionOf('editors'))
      .map(row => ({
        id: EDITOR_DEFAULT + row.id,
        section: 'editors',
        group: 'file-types',
        label: row.label,
        keywords: `default editor open ${row.options.map(option => option.label).join(' ')}`
      }))
  ])
  const editorRow = (id: string) =>
    state().editorDefaults?.find(row => EDITOR_DEFAULT + row.id === id)
  const changeEditorDefault = (category: string, editor: string) =>
    commands().editorDefault(category, editor)
  const searching = () => !!query().trim()
  const results = createMemo(() => searchSettings(entries(), sections(), query()))
  const modified = createMemo(() => state().fields.filter(isModified))
  const countBy = (items: readonly { section: string }[]) =>
    items.reduce(
      (counts, item) => counts.set(item.section, (counts.get(item.section) ?? 0) + 1),
      new Map<string, number>()
    )
  const modifiedCounts = createMemo(() => countBy(modified()))
  const resultCounts = createMemo(() => countBy(results()))
  const isKeybindPage = () => selected() === KEYBINDS || selected().endsWith('-keybinds')

  const elements = createMemo<SidebarWindowElement[]>(() => {
    const badge = (id: string) =>
      (searching() ? resultCounts() : modifiedCounts()).get(id) || undefined
    const categories = state().categories ?? [{ id: 'general', label: 'General' }]
    const grouped = categories
      .map(category => ({
        type: 'category' as const,
        id: category.id,
        label: category.label,
        open: true,
        items: sections()
          .filter(
            section =>
              (section.category ?? 'general') === category.id ||
              (!state().categories && !section.category)
          )
          .map(section => ({
            type: 'item' as const,
            id: section.id,
            label: section.label,
            icon: section.icon,
            badge: badge(section.id)
          }))
      }))
      .filter(category => category.items.length)
    const features = state().featureKeybinds ?? []
    return [
      {
        type: 'item',
        id: MODIFIED,
        label: 'Modified',
        icon: 'circle-dot',
        badge: modified().length || undefined
      },
      ...grouped,
      ...(features.length
        ? [
            {
              type: 'category' as const,
              id: 'feature-keybinds',
              label: 'Feature keybindings',
              open: false,
              items: features.map(feature => ({
                type: 'item' as const,
                id: feature.id,
                label: feature.label,
                icon: 'keyboard'
              }))
            }
          ]
        : [])
    ]
  })

  const scrollTop = () => {
    if (content) content.scrollTop = 0
  }
  const navigate = (id: string) => {
    setQuery('')
    setKeybindFilter('')
    setSelected(id)
    scrollTop()
  }
  /** Leaves search for the entry's page, then scrolls to and briefly marks its row. */
  const reveal = (entry: SettingsEntry) => {
    setQuery('')
    setSelected(entry.section)
    mark(entry.id)
  }
  const searchKeybinds = () => {
    const text = query().replace(MODIFIED_FILTER, '').trim()
    navigate(KEYBINDS)
    setKeybindFilter(text)
  }
  const change = (id: string, value: unknown) => commands().preference(id, value)
  const reset = (id: string) => commands().resetPreference(id)
  const confirmReset = (scope: string, fields: readonly SettingsField[]) =>
    setResetTicket({
      id: `reset-${scope}-${Date.now()}`,
      title:
        scope === MODIFIED
          ? 'Reset all settings?'
          : `Reset ${sectionOf(scope)?.label ?? 'section'} settings?`,
      description: `${fields.length} ${fields.length === 1 ? 'setting returns' : 'settings return'} to Salp's defaults. Themes, keybindings and server options stay as they are.`,
      ids: fields.map(field => field.id)
    })

  let manageWorldsAfterClose = false
  const manageWorlds = () => {
    manageWorldsAfterClose = true
    commands().close()
  }
  const afterClose = () => {
    if (!manageWorldsAfterClose) return
    manageWorldsAfterClose = false
    commands().server.manageWorlds()
  }

  const fieldRow = (field: SettingsField, options: { breadcrumb?: string } = {}) =>
    field.id === 'editorWorkflow' ? (
      <SettingRow
        data-setting={field.id}
        label={field.label}
        description={field.description}
        layout="stacked"
        query={query()}
        highlighted={highlighted() === field.id}
        breadcrumb={options.breadcrumb ? <span>{options.breadcrumb}</span> : undefined}
        modified={isModified(field)}
        onReset={() => reset(field.id)}
      >
        <WorkflowPicker value={String(field.value)} onChange={value => change(field.id, value)} />
      </SettingRow>
    ) : (
      <SettingFieldRow
        field={field}
        onChange={change}
        onReset={reset}
        query={query()}
        highlighted={highlighted() === field.id}
        breadcrumb={options.breadcrumb ? <span>{options.breadcrumb}</span> : undefined}
      />
    )
  /** Search and the Modified page share one grouped result list. */
  const EntryList = (listProps: { entries: readonly SettingsEntry[] }) => (
    <div class="space-y-6">
      <For each={groupBySection(listProps.entries)}>
        {group => {
          const section = () => sectionOf(group.section)
          const groupLabel = (entry: SettingsEntry) =>
            section()?.groups?.find(item => item.id === entry.group)?.label
          return (
            <SettingGroup
              title={section()?.label}
              icon={section()?.icon}
              actions={
                <Button
                  size="xs"
                  variant="ghost"
                  trailingIcon="arrow-right"
                  onClick={() => navigate(group.section)}
                >
                  Open page
                </Button>
              }
            >
              <For each={group.items}>
                {entry => (
                  <Show
                    when={entry.field}
                    fallback={
                      <Show
                        when={editorRow(entry.id)}
                        fallback={
                          <SettingRow
                            label={entry.label}
                            description={entry.description}
                            query={query()}
                            breadcrumb={
                              groupLabel(entry) ? <span>{groupLabel(entry)}</span> : undefined
                            }
                          >
                            <Button
                              size="sm"
                              variant="outline"
                              trailingIcon="arrow-right"
                              aria-label={`Show ${entry.label}`}
                              onClick={() => reveal(entry)}
                            >
                              Show
                            </Button>
                          </SettingRow>
                        }
                      >
                        {row => (
                          <EditorDefaultSettingRow
                            row={row()}
                            onChange={changeEditorDefault}
                            query={query()}
                            breadcrumb="Default editor"
                          />
                        )}
                      </Show>
                    }
                  >
                    {field => fieldRow(field(), { breadcrumb: groupLabel(entry) })}
                  </Show>
                )}
              </For>
            </SettingGroup>
          )
        }}
      </For>
    </div>
  )

  /** Bespoke rows that belong to a registry group on a regular page. */
  const extraRows = (section: string, group: string) => (
    <Switch>
      <Match when={section === 'editors' && group === 'file-types'}>
        <For each={state().editorDefaults ?? []}>
          {(row: EditorDefaultRow) => (
            <EditorDefaultSettingRow
              row={row}
              onChange={changeEditorDefault}
              highlighted={highlighted() === EDITOR_DEFAULT + row.id}
            />
          )}
        </For>
      </Match>
      <Match when={section === 'build' && group === 'project' && state().hasProject}>
        <SettingRow
          data-setting="project-build-profile"
          label="Project build profile"
          description="Used by builds of the open project. Edit profiles below; they are saved under salp.profiles in config.json."
          highlighted={highlighted() === 'project-build-profile'}
        >
          <Select
            ariaLabel="Project build profile"
            class="w-56"
            value={state().buildProfile}
            options={state().buildProfiles.map(profile => ({
              value: profile.name,
              label: profile.name,
              description: profile.description
            }))}
            onValueChange={value => {
              if (value) commands().buildProfile(value)
            }}
          />
        </SettingRow>
        <Show when={state().reloadPolicy}>
          {policy => (
            <ReloadSettingRow
              policy={policy()}
              error={state().reloadError}
              server={state().server?.settings?.reloadOverride}
              highlighted={highlighted() === RELOAD_SETTING}
              onChange={value => commands().reloadPolicy(value)}
              openServer={() => {
                const entry = entries().find(item => item.id === SERVER_RELOAD_SETTING)
                if (entry) reveal(entry)
              }}
            />
          )}
        </Show>
        <ProfileSettings
          profiles={state().profiles ?? []}
          current={state().buildProfile}
          downloads={state().buildDownloads}
          packs={state().packs ?? []}
          commands={commands().profiles}
          highlighted={highlighted()}
        />
      </Match>
      <Match when={section === 'vanilla' && group === 'source' && state().vanilla}>
        {vanilla => (
          <VanillaInstalledRow
            state={vanilla()}
            commands={commands().vanilla}
            highlighted={highlighted()}
          />
        )}
      </Match>
      <Match when={section === 'vanilla' && group === 'downloads' && state().vanilla}>
        <DownloadsLinkRow
          id="vanilla-downloads"
          label="Storage"
          description="Manage installed vanilla packs and other downloads."
          open={() => navigate('storage')}
          highlighted={highlighted()}
        />
      </Match>
      <Match when={section === 'updates' && group === 'status' && state().updates}>
        {updates => (
          <UpdateStatusRow
            state={updates()}
            commands={commands().updates}
            highlighted={highlighted()}
          />
        )}
      </Match>
      <Match when={section === 'updates' && group === 'advanced' && state().updates}>
        {updates => (
          <UpdateVersionRow
            state={updates()}
            commands={commands().updates}
            highlighted={highlighted()}
          />
        )}
      </Match>
      <Match when={section === 'files' && group === 'layout-memory'}>
        <SettingRow
          data-setting="clear-editor-layouts"
          label="Forget remembered layouts"
          description="Open editors keep their current layout. Changes you make afterward can be remembered again."
          highlighted={highlighted() === 'clear-editor-layouts'}
        >
          <Button
            variant="outline"
            size="sm"
            icon="trash-2"
            aria-label="Clear cached editor panel layouts"
            onClick={() => commands().clearEditorPanelCache()}
          >
            Clear cache
          </Button>
        </SettingRow>
      </Match>
    </Switch>
  )
  const hasExtraRows = (section: string, group: string) =>
    (section === 'vanilla' && !!state().vanilla) ||
    (section === 'editors' && group === 'file-types' && !!state().editorDefaults?.length) ||
    (section === 'build' && group === 'project' && state().hasProject) ||
    (section === 'files' && group === 'layout-memory') ||
    (section === 'updates' && (group === 'status' || group === 'advanced') && !!state().updates)

  const SectionPage = (pageProps: { section: SettingsSection }) => {
    const fields = createMemo(() =>
      state().fields.filter(field => field.section === pageProps.section.id)
    )
    const groups = createMemo(() => {
      const known = pageProps.section.groups ?? []
      const ungrouped = fields().filter(field => !known.some(group => group.id === field.group))
      return [
        ...known.map(group => ({
          ...group,
          fields: fields().filter(field => field.group === group.id)
        })),
        ...(ungrouped.length
          ? [{ id: 'other', label: 'Other', description: undefined, fields: ungrouped }]
          : [])
      ].filter(group => group.fields.length || hasExtraRows(pageProps.section.id, group.id))
    })
    const changed = createMemo(() => fields().filter(isModified))
    return (
      <div class="space-y-6">
        <Show when={pageProps.section.id === 'appearance'}>
          <ThemeSettings state={state()} commands={commands()} highlighted={highlighted()} />
        </Show>
        <For each={groups()}>
          {group => (
            <SettingGroup
              title={group.label}
              description={group.description}
              data-setting={group.id === 'file-types' ? 'editor-defaults' : undefined}
            >
              <For each={group.fields} keyed={field => field.id}>
                {field => fieldRow(field())}
              </For>
              {extraRows(pageProps.section.id, group.id)}
            </SettingGroup>
          )}
        </For>
        <Show when={pageProps.section.id === 'dedicated-server' && state().server}>
          {server => (
            <ServerSettings
              server={server()}
              projectReload={state().reloadPolicy ?? undefined}
              highlighted={highlighted()}
              commands={{ ...commands().server, manageWorlds }}
            />
          )}
        </Show>
        <Show when={pageProps.section.id === 'dedicated-server' && state().vanilla}>
          <SettingGroup title="Downloads" icon="download">
            <DownloadsLinkRow
              id="server-downloads"
              label="Storage"
              description="Manage downloaded server versions."
              open={() => navigate('storage')}
              highlighted={highlighted()}
            />
          </SettingGroup>
        </Show>
        <Show when={pageProps.section.id === 'storage' && state().vanilla}>
          {vanilla => <StorageSettings state={vanilla()} commands={commands().vanilla} />}
        </Show>
        <Show when={changed().length && !isKeybindPage()}>
          <div class="flex justify-end">
            <Button
              size="sm"
              variant="ghost"
              icon="rotate-ccw"
              onClick={() => confirmReset(pageProps.section.id, changed())}
            >
              Reset {pageProps.section.label} to defaults
            </Button>
          </div>
        </Show>
      </div>
    )
  }

  const category = (section: SettingsSection | undefined) =>
    state().categories?.find(item => item.id === section?.category)?.label
  const featureLabel = () =>
    state().featureKeybinds?.find(feature => feature.id === selected())?.label

  return (
    <SidebarWindow
      open={state().open}
      onOpenChange={open => {
        if (!open) commands().close()
      }}
      onAfterClose={afterClose}
      title="Settings"
      icon="settings"
      elements={elements()}
      value={searching() ? null : selected()}
      onValueChange={navigate}
      query={query()}
      onQueryChange={setQuery}
      searchPlaceholder="Search settings…"
      navigationWidth="min(16rem, 36vw)"
      height="min(80dvh, 48rem)"
      contentRef={element => {
        content = element
      }}
      navigationFooter={
        // Two aligned hint rows read cleaner than one sentence wrapping mid-phrase in the narrow rail.
        <dl class="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1 px-1 text-2xs text-[var(--salp-text-muted)]">
          <dt class="flex gap-0.5">
            <Kbd size="xs" keys={['mod', 'F']} />
          </dt>
          <dd>Search settings</dd>
          <dt>
            <Button
              variant="link"
              size="2xs"
              class="font-mono"
              label={MODIFIED_FILTER}
              onClick={() => setQuery(MODIFIED_FILTER + ' ')}
            />
          </dt>
          <dd>Show changed settings</dd>
        </dl>
      }
    >
      <Switch>
        <Match when={searching()}>
          <SettingsPageHeader
            icon="search"
            eyebrow="Search"
            title={`${results().length} ${results().length === 1 ? 'result' : 'results'}`}
            description={`Settings matching “${query().trim()}”. Changes apply immediately.`}
            actions={
              <Button size="sm" variant="ghost" icon="keyboard" onClick={searchKeybinds}>
                Search keybindings
              </Button>
            }
          />
          <Show
            when={results().length}
            fallback={
              <Empty
                icon="search-x"
                title="No settings match"
                description="Try fewer words, or look for a shortcut instead."
                actions={
                  <Button size="sm" icon="keyboard" onClick={searchKeybinds}>
                    Search keybindings
                  </Button>
                }
              />
            }
          >
            <EntryList entries={results()} />
          </Show>
        </Match>
        <Match when={selected() === MODIFIED}>
          <SettingsPageHeader
            icon="circle-dot"
            title="Modified settings"
            description="Everything you changed from Salp's defaults on this device. Hover a row to reset it on its own."
            actions={
              <Show when={modified().length}>
                <Button
                  size="sm"
                  variant="outline"
                  tone="danger"
                  icon="rotate-ccw"
                  onClick={() => confirmReset(MODIFIED, modified())}
                >
                  Reset all
                </Button>
              </Show>
            }
          />
          <Show
            when={modified().length}
            fallback={
              <Empty
                icon="sparkles"
                title="Everything is at its default"
                description="Settings you change show up here, so you can review or undo them in one place."
              />
            }
          >
            <EntryList entries={settingsEntries(modified(), sections(), { custom: false })} />
          </Show>
        </Match>
        <Match when={isKeybindPage()}>
          <SettingsPageHeader
            icon="keyboard"
            eyebrow={featureLabel() ? 'Feature keybindings' : 'Workbench'}
            title={featureLabel() ?? 'Keybindings'}
            description="Click a shortcut and press new keys. Enter saves, Escape cancels."
          />
          <KeybindingSettings page={selected()} model={props.model} filter={keybindFilter()} />
        </Match>
        <Match when={sectionOf(selected())}>
          {section => (
            <>
              <SettingsPageHeader
                icon={section().icon}
                eyebrow={category(section())}
                title={section().label}
                description={section().description}
              />
              <SectionPage section={section()} />
            </>
          )}
        </Match>
      </Switch>
      <ConfirmationDialog
        ticket={
          resetTicket()
            ? {
                id: resetTicket()!.id,
                title: resetTicket()!.title,
                description: resetTicket()!.description,
                confirmLabel: 'Reset',
                danger: true
              }
            : null
        }
        onResolve={(_, confirmed) => {
          const ticket = resetTicket()
          setResetTicket(null)
          if (confirmed) for (const id of ticket?.ids ?? []) reset(id)
        }}
      />
    </SidebarWindow>
  )
}
