import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import type { SidebarWindowElement } from '@salplabs/ui/window-model'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import { createKeybindingSettings } from '../keybindingSettings'
import type { Settings } from '../settings'
import type { SettingsSection } from '../fields'
import {
  isModified,
  MODIFIED_FILTER,
  RELOAD_SETTING,
  SERVER_RELOAD_SETTING,
  searchSettings,
  settingsEntries,
  type SettingsEntry
} from '../settingsIndex'

export const MODIFIED = 'modified'
const KEYBINDS = 'keybinds'
const HIGHLIGHT_MS = 1800

export function useSettingsNavigation(settings: () => Settings) {
  const { featureKeybinds, keybinds } = createKeybindingSettings(editorCatalog(), () =>
    settings().registeredActions()
  )
  const [selected, setSelected] = createSignal('appearance')
  const [query, setQuery] = createSignal('')
  const [keybindFilter, setKeybindFilter] = createSignal('')
  const [highlighted, setHighlighted] = createSignal<string | null>(null)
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
    createMemo(() => ({ open: settings().open(), target: settings().initialSection() }), {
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

  const sections = () => settings().sections()
  const sectionOf = (id: string) => sections().find(section => section.id === id)
  const EDITOR_DEFAULT = 'editor-default-'
  const entries = createMemo(
    () => [
      ...settingsEntries(settings().fields(), sections()).filter(
        entry => entry.id !== RELOAD_SETTING || settings().reloadPolicy()
      ),
      ...settings()
        .editorDefaults()
        .filter(() => !!sectionOf('editors'))
        .map(row => ({
          id: EDITOR_DEFAULT + row.id,
          section: 'editors',
          group: 'file-types',
          label: row.label,
          keywords: `default editor open ${row.options.map(option => option.label).join(' ')}`
        }))
    ],
    { lazy: true }
  )
  const editorRow = (id: string) =>
    settings()
      .editorDefaults()
      .find(row => EDITOR_DEFAULT + row.id === id)
  const searching = () => !!query().trim()
  // Only a search reads these.
  const results = createMemo(() => searchSettings(entries(), sections(), query()), { lazy: true })
  const modified = createMemo(() => settings().fields().filter(isModified))
  const countBy = (items: readonly { section: string }[]) =>
    items.reduce(
      (counts, item) => counts.set(item.section, (counts.get(item.section) ?? 0) + 1),
      new Map<string, number>()
    )
  const modifiedCounts = createMemo(() => countBy(modified()))
  const resultCounts = createMemo(() => countBy(results()), { lazy: true })
  const isKeybindPage = () => selected() === KEYBINDS || selected().endsWith('-keybinds')

  const elements = createMemo<SidebarWindowElement[]>(() => {
    const badge = (id: string) =>
      (searching() ? resultCounts() : modifiedCounts()).get(id) || undefined
    const categories = settings().categories
    const grouped = categories
      .map(category => ({
        type: 'category' as const,
        id: category.id,
        label: category.label,
        open: true,
        items: sections()
          .filter(section => (section.category ?? 'general') === category.id)
          .map(section => ({
            type: 'item' as const,
            id: section.id,
            label: section.label,
            icon: section.icon,
            badge: badge(section.id)
          }))
      }))
      .filter(category => category.items.length)
    return [
      {
        type: 'item',
        id: MODIFIED,
        label: 'Modified',
        icon: 'circle-dot',
        badge: modified().length || undefined
      },
      ...grouped,
      ...(featureKeybinds.length
        ? [
            {
              type: 'category' as const,
              id: 'feature-keybinds',
              label: 'Feature keybindings',
              open: false,
              items: featureKeybinds.map(feature => ({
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
  const category = (section: SettingsSection | undefined) =>
    settings().categories.find(item => item.id === section?.category)?.label
  const featureLabel = () => featureKeybinds.find(feature => feature.id === selected())?.label

  return {
    selected,
    query,
    setQuery,
    keybindFilter,
    highlighted,
    keybinds,
    sectionOf,
    editorRow,
    searching,
    results,
    modified,
    isKeybindPage,
    elements,
    navigate,
    reveal,
    searchKeybinds,
    category,
    featureLabel,
    setContent(element: HTMLDivElement) {
      content = element
    },
    editorSettingId: (id: string) => EDITOR_DEFAULT + id,
    modifiedEntries: () => settingsEntries(modified(), sections(), { custom: false }),
    openServer() {
      const entry = entries().find(item => item.id === SERVER_RELOAD_SETTING)
      if (entry) reveal(entry)
    }
  }
}
