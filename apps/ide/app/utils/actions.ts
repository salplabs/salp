import { createContext, createMemo, createSignal, runWithOwner } from '@solidjs/signals'

import { CHORD_SEPARATOR, keyboardCombo, keyboardKey } from '@salpland/ui'
import { isMacPlatform, normalizeKeyboardShortcut } from './keyboard'
import { browserStorage, readStored, removeStored, writeStored } from './persistentStorage'

/** One key combination, pressed at once. */
export type KeybindStroke = {
  key: string
  /** Primary application modifier: Command on macOS, Control elsewhere. */
  primary?: boolean
  shift?: boolean
  alt?: boolean
}

/** A shortcut: one stroke, or a VS Code-style chord such as `Mod+K S` when `second` is set. */
export type ActionKeybind = KeybindStroke & { second?: KeybindStroke }

/** Something shortcuts can trigger, as the chord tracker sees it. */
export type KeybindTarget = {
  keybinds: readonly ActionKeybind[]
  /** The user chose these shortcuts, so they win over defaults that need the same first stroke. */
  customized: boolean
  /** Omitted when the focused surface runs the command from the marked key event itself. */
  run?: () => void
}

export type ActionContext<Target = unknown> = {
  hasProject: boolean
  dirtyCount: number
  actionRevision?: number
  /** True when the keyboard/native invocation originated in the focused editor group. */
  editorFocused?: boolean
  /** A form or generic rich-text input owns standard native Edit commands. */
  nativeInputFocused?: boolean
  /** Selected form/UI text owns Copy independently of editor focus. */
  nativeCopyAvailable?: boolean
  /** The focused text editor pastes through the native paste event. */
  nativePasteAvailable?: boolean
  /** Optional target supplied by contextual surfaces such as tabs or explorer rows. */
  target?: Target
  editorGroupId?: string
}

/** Context is supplied by the owning editor group, never the last focused pane. */
export const actionContextKey = createContext<(() => ActionContext) | null>(null, 'action-context')

export type ActionValue<T> = T | (() => T)

export type IdeActionColor =
  | 'error'
  | 'primary'
  | 'secondary'
  | 'success'
  | 'info'
  | 'warning'
  | 'neutral'

export type IdeActionSurface = 'tabBar' | 'menu' | 'command' | 'contextMenu'

type IdeActionCommon = {
  id: string
  title: ActionValue<string>
  category?: string
  icon?: ActionValue<string>
  color?: IdeActionColor
  tooltip?: ActionValue<string>
  keywords?: string[]
  /** Stable preference identity for commands whose internal IDs were migrated. */
  keybindId?: string
  defaultKeybind?: ActionKeybind
  surfaces?: Partial<Record<IdeActionSurface, boolean>>
  /** Explicit top-level application menu group. Categories stay command-only. */
  menuGroup?: string | false
  menuSection?: string
  /** Visual emphasis only; it does not make an action a toggle. */
  active?: ActionValue<boolean>
  /**
   * A count or short label on the action's toolbar button, e.g. the number of
   * problems. Hidden when empty, zero or undefined.
   */
  badge?: ActionValue<string | number | null | undefined>
  /** Badge color; defaults to the action's color. */
  badgeColor?: ActionValue<IdeActionColor>
  submenu?: IdeActionGroup[] | (() => IdeActionGroup[])
  /** Keep a submenu visible, disabled, when it has no entries instead of dropping it. */
  keepWhenEmpty?: boolean
  /** Secondary text shown under the title in menus that support it. */
  description?: ActionValue<string | undefined>
  /** An everyday action context menus show in their icon bar. */
  quick?: boolean
  /** Keyboard/native invocations require focus in the owning editor group. */
  requiresEditorFocus?: boolean
  when?: (ctx: ActionContext) => boolean
  disabled?: ActionValue<boolean>
  run?: (ctx?: ActionContext) => void | Promise<void>
}

/** Toggle semantics are explicit and do not conflict with structural entry `type`. */
type IdeActionControl =
  | { control?: 'button'; pressed?: never }
  | { control: 'toggle'; pressed: ActionValue<boolean> }
export type IdeAction = IdeActionCommon & IdeActionControl

export type IdeActionDivider = { type: 'divider' }
/**
 * A search field in an editor's action bar (e.g. "Find a setting"). It is a
 * toolbar control only: menus and the command palette skip it.
 */
export type IdeActionSearch = {
  type: 'search'
  id: string
  label: string
  placeholder?: string
  value: ActionValue<string>
  onInput: (value: string) => void
  /** Escape or Enter inside the field. */
  onKeydown?: (event: KeyboardEvent) => void
}
export type IdeActionEntry = IdeAction | IdeActionDivider | IdeActionSearch

export type IdeActionGroup = {
  id: string
  label?: string
  /** How actions in this group are presented in compact editor toolbars. */
  displayMode?: 'compact' | 'expanded'
  /** Toolbar placement for editor-local actions. */
  placement?: 'start' | 'end'
  actions: IdeAction[]
  /** Explicitly ordered actions and dividers. `actions` remains a compatibility shorthand. */
  entries?: IdeActionEntry[]
}

type IdeActionSource = {
  actions?: () => IdeAction[]
  groups?: () => IdeActionGroup[]
}

export type MenuEntry =
  | { type: 'action'; action: IdeAction }
  | { type: 'separator' }
  | {
      type: 'submenu'
      /** The action that opens this submenu. */
      actionId?: string
      label: string
      icon?: string
      color?: IdeActionColor
      badge?: string
      badgeColor?: IdeActionColor
      description?: string
      disabled?: boolean
      entries: MenuEntry[]
    }

export type IdeMenuGroup = {
  id: string
  label?: string
  /** Normalized recursive entries shared by browser and native menu renderers. */
  entries: MenuEntry[]
}

type ActionMatch = { action: IdeAction; score: number }

const IDE_MENU_GROUP_ORDER = ['File', 'Edit', 'View', 'Run', 'Build', 'Help'] as const

const KEYBIND_CHANGE_EVENT = 'salp:keybind-change'
const KEYBIND_STORAGE_PREFIX = 'salp-ide-keybind:'

const keybindStorageKey = (actionId: string) => KEYBIND_STORAGE_PREFIX + actionId

type KeybindOwner = Pick<IdeAction, 'id' | 'keybindId' | 'defaultKeybind'>

/** The user's shortcuts by storage id. Each key press asks for many, so they stay out of storage. */
const keybindOverrides = new Map<string, ActionKeybind[] | undefined>()

/** The user's shortcuts for an action; an empty list unbinds it, undefined keeps the defaults. */
function keybindOverride(storageId: string): ActionKeybind[] | undefined {
  if (!keybindOverrides.has(storageId))
    keybindOverrides.set(storageId, readKeybindOverride(storageId))
  return keybindOverrides.get(storageId)
}

function readKeybindOverride(storageId: string): ActionKeybind[] | undefined {
  try {
    const raw = readStored(browserStorage(), keybindStorageKey(storageId))
    if (!raw) return undefined
    const parsed: unknown = JSON.parse(raw)
    // Overrides stored a single shortcut before an action could have several.
    const values = Array.isArray(parsed) ? parsed : [parsed]
    const keybinds = values.map(normalizeKeybind)
    if (keybinds.every(bind => bind)) return keybinds as ActionKeybind[]
  } catch {
    // Ignore corrupt overrides.
  }
  return undefined
}

/** Every shortcut that triggers an action, in the order the user arranged them. */
export function resolveKeybinds(
  action: KeybindOwner,
  defaults: readonly ActionKeybind[] = action.defaultKeybind ? [action.defaultKeybind] : []
): readonly ActionKeybind[] {
  return keybindOverride(action.keybindId ?? action.id) ?? defaults
}

/** The first shortcut, for menus and hints that show only one. */
export function resolveKeybind(action: KeybindOwner): ActionKeybind | undefined {
  return resolveKeybinds(action)[0]
}

export function hasKeybindOverride(storageId: string): boolean {
  return keybindOverride(storageId) !== undefined
}

/** Replaces an action's shortcuts; `[]` unbinds it and null restores its defaults. */
export function setKeybindOverride(actionId: string, keybinds: readonly ActionKeybind[] | null) {
  const key = keybindStorageKey(actionId)
  const storage = browserStorage()
  const normalized = keybinds?.map(normalizeKeybind).filter((bind): bind is ActionKeybind => !!bind)
  if (!normalized) removeStored(storage, key)
  else
    writeStored(
      storage,
      key,
      JSON.stringify(
        normalized.filter(
          (bind, index) => normalized.findIndex(other => sameKeybind(other, bind)) === index
        )
      )
    )
  keybindOverrides.delete(actionId)
  window.dispatchEvent(new Event(KEYBIND_CHANGE_EVENT))
}

export function actionKeybindFromEvent(
  event: KeyboardEvent,
  mac = isMacPlatform()
): KeybindStroke | undefined {
  if (
    event.isComposing ||
    event.repeat ||
    !event.key ||
    /^(Meta|OS|Control|Shift|Alt|AltGraph|Fn|FnLock|Hyper|Super|Symbol|SymbolLock|Dead|Unidentified|Process)$/.test(
      event.key
    )
  )
    return undefined
  const secondaryCommand = mac ? event.ctrlKey : event.metaKey
  if (secondaryCommand) return undefined
  const normalized = normalizeKeyboardShortcut(event, mac)
  return {
    key: normalized.key.length === 1 ? normalized.key.toLowerCase() : normalized.key,
    primary: mac ? event.metaKey : event.ctrlKey,
    shift: event.shiftKey || undefined,
    alt: normalized.alt || undefined
  }
}

/** Modifiers held during a key event, as display parts, while a recording waits for its key. */
export function heldModifierParts(
  event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  mac = isMacPlatform()
): string[] {
  const parts = displayKeybindParts(
    {
      key: '',
      primary: mac ? event.metaKey : event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey
    },
    mac
  )
  return parts.filter(Boolean)
}

/**
 * What a key event adds to a shortcut being recorded. `first` is the stroke recorded so far:
 * the next one turns it into a chord, and until then it can be saved on its own.
 */
export function recordKeybind(
  event: KeyboardEvent,
  first?: KeybindStroke,
  mac = isMacPlatform()
): { keys: string[]; complete: boolean; bind?: ActionKeybind } {
  const stroke = event.type === 'keydown' ? actionKeybindFromEvent(event, mac) : undefined
  const held = heldModifierParts(event, mac)
  const bind = first && stroke ? { ...first, second: stroke } : (stroke ?? first)
  if (bind && (stroke || !held.length))
    return { keys: displayKeybindParts(bind, mac), complete: true, bind }
  const lead = first ? [...displayKeybindParts(first, mac), CHORD_SEPARATOR] : []
  return { keys: [...lead, ...held], complete: false, bind }
}

function sameStroke(a: KeybindStroke, b: KeybindStroke): boolean {
  return (
    a.key.toLowerCase() === b.key.toLowerCase() &&
    !!a.primary === !!b.primary &&
    !!a.shift === !!b.shift &&
    !!a.alt === !!b.alt
  )
}

export function sameKeybind(a: ActionKeybind, b: ActionKeybind): boolean {
  if (!sameStroke(a, b)) return false
  return a.second && b.second ? sameStroke(a.second, b.second) : !a.second && !b.second
}

/** Whether both cannot work together: the same keys, or one is the first stroke of the other. */
export function keybindsConflict(a: ActionKeybind, b: ActionKeybind): boolean {
  return sameKeybind(a, b) || (!a.second !== !b.second && sameStroke(a, b))
}

/** Normalize stored keybinds; a chord with an unreadable second stroke is not a shortcut. */
function normalizeKeybind(value: unknown): ActionKeybind | undefined {
  const bind: ActionKeybind | undefined = normalizeStroke(value)
  const stored = (value as { second?: unknown } | null)?.second
  if (!bind || stored === undefined) return bind
  const second = normalizeStroke(stored)
  return second && { ...bind, second }
}

/** Includes the pre-`primary` `meta` field. */
function normalizeStroke(value: unknown): KeybindStroke | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.key !== 'string') return undefined

  const bind: KeybindStroke = { key: record.key }
  const primary =
    typeof record.primary === 'boolean'
      ? record.primary
      : typeof record.meta === 'boolean'
        ? record.meta
        : undefined
  if (primary !== undefined) bind.primary = primary
  if (typeof record.shift === 'boolean') bind.shift = record.shift
  if (typeof record.alt === 'boolean') bind.alt = record.alt
  return bind
}

const keybindRevision = createSignal(0, { ownedWrite: true })
if (typeof window !== 'undefined') {
  window.addEventListener(KEYBIND_CHANGE_EVENT, () => keybindRevision[1](count => count + 1))
  // Another window changed a shortcut, or cleared the storage.
  window.addEventListener('storage', ({ key }) => {
    if (key !== null && !key.startsWith(KEYBIND_STORAGE_PREFIX)) return
    keybindOverrides.clear()
    window.dispatchEvent(new Event(KEYBIND_CHANGE_EVENT))
  })
}

/** Makes the reactive scope that calls it follow the user's shortcuts. */
export function trackKeybinds() {
  void keybindRevision[0]()
}

export function onKeybindChange(listener: () => void) {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener(KEYBIND_CHANGE_EVENT, listener)
  return () => window.removeEventListener(KEYBIND_CHANGE_EVENT, listener)
}

export function keybindParts(bind: ActionKeybind, mac = isMacPlatform()): string[] {
  const parts: string[] = []
  if (bind.primary) parts.push(mac ? 'meta' : 'ctrl')
  if (bind.alt) parts.push('alt')
  if (bind.shift) parts.push('shift')
  parts.push(bind.key.length === 1 ? bind.key.toUpperCase() : bind.key)
  if (bind.second) parts.push(CHORD_SEPARATOR, ...keybindParts(bind.second, mac))
  return parts
}

/** Each key as menus, tooltips and the palette show it, through the shared Kbd labels. */
export function displayKeybindParts(bind: ActionKeybind, mac = isMacPlatform()): string[] {
  return keybindParts(bind, mac).map(part => keyboardKey(part, mac ? 'mac' : 'linux').label)
}

/** The shortcut the way menus print it: `⌘K S`, or `Ctrl+K S` off macOS. */
export function compactKeybind(bind: ActionKeybind, mac = isMacPlatform()): string {
  return keyboardCombo(keybindParts(bind, mac), mac ? 'mac' : 'linux').label
}

export function resolveActionValue<T>(value: ActionValue<T> | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : (value ?? fallback)
}

export function resolveActionGroups(action: IdeAction): IdeActionGroup[] {
  const submenu = action.submenu
  if (!submenu) return []
  const groups = typeof submenu === 'function' ? submenu() : submenu
  return groups
    .map(group => {
      const entries = group.entries ?? group.actions
      const filtered = entries.filter(entry => {
        if ('type' in entry) return true
        return entry.id !== action.id || !!action.run
      })
      const actions = filtered.filter((entry): entry is IdeAction => !('type' in entry))
      return { ...group, actions, entries: filtered }
    })
    .filter(group => group.actions.length > 0)
}

function groupEntries(group: IdeActionGroup): IdeActionEntry[] {
  return group.entries ?? group.actions
}

/**
 * Depth-first walk of an action and its submenu tree with cycle protection.
 * Leaf actions (no submenu) avoid allocating a `Set` or intermediate arrays;
 * returning `true` from `visit` stops traversal early.
 */
function walkActionTree(
  action: IdeAction,
  ancestors: Set<IdeAction> | null,
  visit: (action: IdeAction) => boolean | void
): boolean {
  if (ancestors?.has(action)) return false
  if (visit(action) === true) return true
  const submenu = action.submenu
  if (!submenu) return false
  const groups = typeof submenu === 'function' ? submenu() : submenu
  if (groups.length === 0) return false
  const seen = ancestors ?? new Set<IdeAction>()
  seen.add(action)
  try {
    for (const group of groups) {
      const entries = groupEntries(group)
      for (const entry of entries) {
        if ('type' in entry) continue
        if (entry.id === action.id && !action.run) continue
        if (walkActionTree(entry, seen, visit)) return true
      }
    }
  } finally {
    seen.delete(action)
  }
  return false
}

function isCommandLeaf(action: IdeAction): boolean {
  return !!action.run || !action.submenu
}

export function flattenActionGroups(groups: readonly IdeActionGroup[]): IdeAction[] {
  const out: IdeAction[] = []
  const collect = (action: IdeAction) => {
    out.push(action)
  }
  for (const group of groups) {
    for (const entry of groupEntries(group)) {
      if (!('type' in entry)) walkActionTree(entry, null, collect)
    }
  }
  return out
}

export function actionIsAvailable(action: IdeAction, ctx: ActionContext): boolean {
  return (
    (!action.requiresEditorFocus || ctx.editorFocused !== false) &&
    (!action.when || action.when(ctx)) &&
    !resolveActionValue(action.disabled, false)
  )
}

/** Numeric zero is an empty count; a string such as '0' remains an intentional label. */
export function resolveActionBadge(action: Pick<IdeActionCommon, 'badge'>): string | undefined {
  const value = resolveActionValue(action.badge, null)
  return value == null || value === 0 || value === '' ? undefined : String(value)
}

/** Resolve the same presentation for every UI surface. */
export function resolveAction(action: IdeAction, ctx: ActionContext) {
  return {
    title: resolveActionValue(action.title, ''),
    icon: resolveActionValue(action.icon, undefined),
    tooltip: resolveActionValue(action.tooltip, resolveActionValue(action.title, '')),
    disabled: !actionIsAvailable(action, ctx),
    active: action.active === undefined ? undefined : resolveActionValue(action.active, false),
    control: action.control ?? 'button',
    pressed: action.control === 'toggle' ? resolveActionValue(action.pressed, false) : undefined,
    badge: resolveActionBadge(action),
    badgeColor: resolveActionValue(action.badgeColor, action.color),
    keybind: resolveKeybind(action)
  }
}

/** All invocation paths recheck current state, including previously opened menus. */
export async function invokeAction(action: IdeAction, ctx: ActionContext): Promise<boolean> {
  if (!action.run || !actionIsAvailable(action, ctx)) return false
  await action.run(ctx)
  return true
}

function menuEntryForAction(
  action: IdeAction,
  ctx: ActionContext,
  surface: IdeActionSurface = 'menu'
): MenuEntry | null {
  if (action.surfaces?.[surface] === false) return null
  const disabled = !actionIsAvailable(action, ctx)
  const submenuGroups = resolveActionGroups(action)
  if (action.submenu) {
    const entries = menuEntriesForGroups(submenuGroups, ctx, surface)
    // An opted-in submenu with nothing to offer stays visible as a disabled entry.
    const keptEmpty = entries.length === 0 && !action.run && !!action.keepWhenEmpty
    if (entries.length > 0 || keptEmpty) {
      // A submenu parent may also have a dedicated action (for example, the
      // default Perspective view). Keep that action reachable as the first
      // item in every menu surface instead of silently dropping its handler.
      const parentEntries = action.run
        ? [{ type: 'action' as const, action }, { type: 'separator' as const }]
        : []
      return {
        type: 'submenu',
        actionId: action.id,
        label: resolveActionValue(action.title, ''),
        icon: resolveActionValue(action.icon, undefined),
        description: resolveActionValue(action.description, undefined),
        disabled: disabled || keptEmpty,
        color: action.color,
        badge: resolveActionBadge(action),
        badgeColor: resolveActionValue(action.badgeColor, action.color),
        entries: [...parentEntries, ...entries]
      }
    }
  }
  return action.run ? { type: 'action', action } : null
}

function menuEntriesForGroups(
  groups: IdeActionGroup[],
  ctx: ActionContext,
  surface: IdeActionSurface = 'menu'
): MenuEntry[] {
  const result: MenuEntry[] = []
  for (const group of groups) {
    const entries: MenuEntry[] = []
    for (const entry of groupEntries(group)) {
      if ('type' in entry) {
        if (entry.type === 'search') continue
        if (entries.length > 0 && entries[entries.length - 1]?.type !== 'separator')
          entries.push({ type: 'separator' })
        continue
      }
      const menuEntry = menuEntryForAction(entry, ctx, surface)
      if (menuEntry) entries.push(menuEntry)
    }
    while (entries.at(-1)?.type === 'separator') entries.pop()
    if (entries.length === 0) continue
    if (result.length > 0 && result.at(-1)?.type !== 'separator') result.push({ type: 'separator' })
    result.push(...entries)
  }
  return result
}

export function actionMenuEntries(
  groups: IdeActionGroup[],
  ctx: ActionContext,
  surface: IdeActionSurface = 'menu'
): MenuEntry[] {
  return menuEntriesForGroups(groups, ctx, surface)
}

/** Set on the keydown that completes a chord; a symbol property also reads through event proxies. */
const CHORD_START = Symbol('chord-start')
type ChordEvent = KeyboardEvent & { [CHORD_START]?: KeybindStroke }

/** Marks `event` as the second stroke after `first`, so only that chord's shortcuts match it. */
export function markChordEvent(event: KeyboardEvent, first: KeybindStroke) {
  ;(event as ChordEvent)[CHORD_START] = first
}

/** What an event presses, read once because every shortcut is compared with it. */
export type PressedKeys = {
  /** A shortcut with the same number has the same modifiers; `-1` equals none. */
  readonly modifiers: number
  readonly key: string
  /** The stroke before this one if the tracker marked the event as the end of a chord. */
  readonly first: KeybindStroke | undefined
}

export function pressedKeys(event: KeyboardEvent, mac = isMacPlatform()): PressedKeys {
  // `primary` is the cross-platform application modifier: Command on Apple
  // platforms, Control elsewhere. The other modifier must remain distinct;
  // otherwise Ctrl+S would trigger a Cmd+S action on macOS.
  const secondary = mac ? event.ctrlKey : event.metaKey
  const { key, alt } = normalizeKeyboardShortcut(event, mac)
  return {
    modifiers: secondary
      ? -1
      : packModifiers(mac ? event.metaKey : event.ctrlKey, event.shiftKey, alt),
    key: key.toLowerCase(),
    first: (event as ChordEvent)[CHORD_START]
  }
}

function packModifiers(primary: boolean, shift: boolean, alt: boolean): number {
  return (primary ? 1 : 0) | (shift ? 2 : 0) | (alt ? 4 : 0)
}

/** Whether the keys are this one stroke, whatever came before it. */
export function pressesStroke(pressed: PressedKeys, bind: KeybindStroke): boolean {
  return (
    packModifiers(!!bind.primary, !!bind.shift, !!bind.alt) === pressed.modifiers &&
    bind.key.length === pressed.key.length &&
    bind.key.toLowerCase() === pressed.key
  )
}

/** Matches single strokes, and chords once the tracker marked the event as their second stroke. */
export function pressesKeybind(pressed: PressedKeys, bind: ActionKeybind): boolean {
  const { first } = pressed
  if (!first || !bind.second) return !first && !bind.second && pressesStroke(pressed, bind)
  return pressesStroke(pressed, bind.second) && sameStroke(first, bind)
}

/** For a single shortcut. Whoever compares several reads the keys once instead. */
export function eventMatchesKeybind(
  event: KeyboardEvent,
  bind: ActionKeybind,
  mac = isMacPlatform()
): boolean {
  return pressesKeybind(pressedKeys(event, mac), bind)
}

const titleOrder = new Intl.Collator()

function byTitle(left: IdeAction, right: IdeAction): number {
  return titleOrder.compare(resolveActionValue(left.title, ''), resolveActionValue(right.title, ''))
}

/** Sorts a copy, resolving each title once. */
function sortedByTitle(actions: readonly IdeAction[]): IdeAction[] {
  return actions
    .map(action => ({ action, title: resolveActionValue(action.title, '') }))
    .sort((left, right) => titleOrder.compare(left.title, right.title))
    .map(entry => entry.action)
}

/** The commands of every source's actions, walked once per change of those actions. */
type CommandIndex = {
  /** Every command, with those the menus keep from the palette; the first with an ID wins. */
  byId: ReadonlyMap<string, IdeAction>
  /** The palette's commands, in the order of the sources. */
  commands: readonly IdeAction[]
  /** Each menu's top-level actions, in the order of the menu bar. */
  menus: ReadonlyMap<string, IdeAction[]>
  /** The commands that begin with a stroke, by `strokeId`; made for the first key pressed. */
  strokes: ReadonlyMap<string, IdeAction[]> | undefined
}

const strokeId = (modifiers: number, key: string) => modifiers + key
const bindStrokeId = (bind: KeybindStroke) =>
  strokeId(packModifiers(!!bind.primary, !!bind.shift, !!bind.alt), bind.key.toLowerCase())

/** The stroke that a shortcut must begin with to match the keys. */
const firstStroke = (pressed: PressedKeys) =>
  pressed.first ? bindStrokeId(pressed.first) : strokeId(pressed.modifiers, pressed.key)

function indexStrokes(commands: readonly IdeAction[]) {
  const strokes = new Map<string, IdeAction[]>()
  for (const action of commands) {
    if (!action.run) continue
    for (const bind of resolveKeybinds(action)) {
      const id = bindStrokeId(bind)
      const bound = strokes.get(id)
      if (!bound) strokes.set(id, [action])
      else if (bound.at(-1) !== action) bound.push(action)
    }
  }
  return strokes
}

export function createActionRegistry() {
  const sources = new Map<string, IdeActionSource>()
  const revision = createSignal(0)
  const publishRevision = () => runWithOwner(null, () => revision[1](previous => previous + 1))

  const index = createMemo((): CommandIndex => {
    void revision[0]()
    trackKeybinds()
    const byId = new Map<string, IdeAction>()
    const commands: IdeAction[] = []
    const seen = new Set<string>()
    const menus = new Map<string, IdeAction[]>(IDE_MENU_GROUP_ORDER.map(label => [label, []]))
    const visit = (action: IdeAction) => {
      if (!isCommandLeaf(action)) return
      if (!byId.has(action.id)) byId.set(action.id, action)
      if (action.surfaces?.command === false || seen.has(action.id)) return
      seen.add(action.id)
      commands.push(action)
    }
    for (const source of sources.values()) {
      for (const action of source.actions?.() ?? []) {
        walkActionTree(action, null, visit)
        if (!action.menuGroup || action.surfaces?.menu === false) continue
        const menu = menus.get(action.menuGroup)
        if (menu) menu.push(action)
        else menus.set(action.menuGroup, [action])
      }
    }
    return { byId, commands, menus, strokes: undefined }
  })

  /** Follows the titles that change with the state of an editor. */
  const sorted = createMemo(() => sortedByTitle(index().commands))

  function registerSource(id: string, source: IdeActionSource) {
    if (sources.has(id)) throw new Error(`Action source already registered: ${id}`)
    sources.set(id, source)
    publishRevision()
    return () => {
      if (sources.get(id) === source) unregisterSource(id)
    }
  }

  function unregisterSource(id: string) {
    if (sources.delete(id)) publishRevision()
  }

  /** The commands of the focused editor, which it replaces with every change of its state. */
  function visitGroupLeaves(visit: (action: IdeAction) => boolean | void): void {
    const visitLeaf = (action: IdeAction) => (isCommandLeaf(action) ? visit(action) : false)
    for (const source of sources.values()) {
      if (!source.groups) continue
      for (const group of source.groups()) {
        for (const entry of groupEntries(group)) {
          if (!('type' in entry) && walkActionTree(entry, null, visitLeaf)) return
        }
      }
    }
  }

  function get(id: string): IdeAction | undefined {
    let found = index().byId.get(id)
    if (!found)
      visitGroupLeaves(action => {
        if (action.id !== id) return false
        found = action
        return true
      })
    return found
  }

  function list(): IdeAction[] {
    const commands = [...sorted()]
    const seen = new Set(commands.map(action => action.id))
    visitGroupLeaves(action => {
      if (action.surfaces?.command === false || seen.has(action.id)) return
      seen.add(action.id)
      commands.push(action)
    })
    // Already in order but for what the focused editor adds.
    return commands.length > sorted().length ? commands.sort(byTitle) : commands
  }

  function enabled(ctx: ActionContext): IdeAction[] {
    return list().filter(action => actionIsAvailable(action, ctx))
  }

  /** The menus that have actions, in the order of the menu bar. */
  function menuLabels(): string[] {
    const labels: string[] = []
    for (const [label, actions] of index().menus) if (actions.length) labels.push(label)
    return labels
  }

  /** What one menu shows now. Following the state of every action, it is for an open menu. */
  function menuEntries(label: string, ctx: ActionContext): MenuEntry[] {
    const entries: MenuEntry[] = []
    let last: string | undefined
    for (const action of index().menus.get(label) ?? []) {
      const entry = menuEntryForAction(action, ctx, 'menu')
      if (!entry) continue
      const section = action.menuSection
      if (entries.length && section !== undefined && last !== section)
        entries.push({ type: 'separator' })
      entries.push(entry)
      last = section
    }
    return entries
  }

  function menuGroups(ctx: ActionContext): IdeMenuGroup[] {
    return menuLabels()
      .map(label => ({ id: label, label, entries: menuEntries(label, ctx) }))
      .filter(group => group.entries.length > 0)
  }

  function match(query: string, ctx: ActionContext): ActionMatch[] {
    const q = query.trim().toLowerCase()
    const actions = enabled(ctx)
    if (!q) return actions.map(action => ({ action, score: 2 }))
    return actions
      .filter(action =>
        [
          resolveActionValue(action.title, ''),
          action.id,
          action.category ?? '',
          ...(action.keywords ?? [])
        ]
          .join(' ')
          .toLowerCase()
          .includes(q)
      )
      .map(action => ({
        action,
        score: resolveActionValue(action.title, '').toLowerCase().startsWith(q) ? 2 : 0
      }))
      .sort((a, b) => b.score - a.score)
  }

  async function run(id: string, ctx: ActionContext): Promise<boolean> {
    const action = get(id)
    return action ? invokeAction(action, ctx) : false
  }

  /** The available actions with a shortcut that `matches` and begins with `stroke`. */
  function bound(
    stroke: string,
    ctx: ActionContext,
    matches: (bind: ActionKeybind) => boolean
  ): IdeAction[] {
    const current = index()
    const strokes = (current.strokes ??= indexStrokes(current.commands))
    const found = (strokes.get(stroke) ?? []).filter(
      action => resolveKeybinds(action).some(matches) && actionIsAvailable(action, ctx)
    )
    visitGroupLeaves(action => {
      if (!action.run || action.surfaces?.command === false) return
      if (!resolveKeybinds(action).some(matches) || !actionIsAvailable(action, ctx)) return
      if (!current.byId.has(action.id) && !found.some(other => other.id === action.id))
        found.push(action)
    })
    return found.length > 1 ? found.sort(byTitle) : found
  }

  /** The available actions that `pressed` runs, or whose chord it begins, for the chord tracker. */
  function keybindTargets(pressed: PressedKeys, ctx: ActionContext): KeybindTarget[] {
    return bound(firstStroke(pressed), ctx, bind =>
      pressed.first ? pressesKeybind(pressed, bind) : pressesStroke(pressed, bind)
    ).map(action => ({
      keybinds: resolveKeybinds(action),
      customized: hasKeybindOverride(action.keybindId ?? action.id),
      run: () => void invokeAction(action, ctx)
    }))
  }

  async function handleKeydown(event: KeyboardEvent, ctx: ActionContext): Promise<boolean> {
    const pressed = pressedKeys(event)
    const [action] = bound(firstStroke(pressed), ctx, bind => pressesKeybind(pressed, bind))
    if (!action) return false
    event.preventDefault()
    return invokeAction(action, ctx)
  }

  return {
    registerSource,
    get,
    list,
    enabled,
    menuLabels,
    menuEntries,
    menuGroups,
    match,
    run,
    keybindTargets,
    handleKeydown
  }
}

export type ActionRegistry = ReturnType<typeof createActionRegistry>
