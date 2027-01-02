import { createContext, createMemo, createSignal, runWithOwner } from '@solidjs/signals'

import {
  bindStrokeId,
  firstStroke,
  hasKeybindOverride,
  pressedKeys,
  pressesKeybind,
  pressesStroke,
  resolveKeybind,
  resolveKeybinds,
  trackKeybinds,
  type PressedKeys
} from './keybinds'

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
  inputFocused?: boolean
  /** Selected form/UI text owns Copy independently of editor focus. */
  browserCopyAvailable?: boolean
  /** The focused text editor pastes through the native paste event. */
  browserPasteAvailable?: boolean
  /** Optional target supplied by contextual surfaces such as tabs or explorer rows. */
  target?: Target
}

/** Context is supplied by the owning editor group, never the last focused pane. */
export const actionContextKey = createContext<(() => ActionContext) | null>(null, 'action-context')

type ActionValue<T> = T | (() => T)

export type AppActionColor =
  | 'error'
  | 'primary'
  | 'secondary'
  | 'success'
  | 'info'
  | 'warning'
  | 'neutral'

export type AppActionSurface = 'tabBar' | 'menu' | 'command' | 'contextMenu'

type AppActionCommon = {
  id: string
  title: ActionValue<string>
  category?: string
  icon?: ActionValue<string>
  color?: AppActionColor
  tooltip?: ActionValue<string>
  keywords?: string[]
  /** Shortcut shared by commands in different editors. */
  keybindId?: string
  defaultKeybind?: ActionKeybind
  surfaces?: Partial<Record<AppActionSurface, boolean>>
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
  badgeColor?: ActionValue<AppActionColor>
  submenu?: AppActionGroup[] | (() => AppActionGroup[])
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
type AppActionControl =
  | { control?: 'button'; pressed?: never }
  | { control: 'toggle'; pressed: ActionValue<boolean> }
export type AppAction = AppActionCommon & AppActionControl

type AppActionDivider = { type: 'divider' }
export type AppActionEntry = AppAction | AppActionDivider

export type AppActionGroup = {
  id: string
  label?: string
  /** How actions in this group are presented in compact editor toolbars. */
  displayMode?: 'compact' | 'expanded'
  /** Toolbar placement for editor-local actions. */
  placement?: 'start' | 'end'
  actions: AppAction[]
  /** Explicitly ordered actions and dividers. `actions` remains a compatibility shorthand. */
  entries?: AppActionEntry[]
}

type AppActionSource = {
  actions?: () => AppAction[]
  groups?: () => AppActionGroup[]
}

export type MenuEntry =
  | { type: 'action'; action: AppAction }
  | { type: 'separator' }
  | {
      type: 'submenu'
      /** The action that opens this submenu. */
      actionId?: string
      label: string
      icon?: string
      color?: AppActionColor
      badge?: string
      badgeColor?: AppActionColor
      description?: string
      disabled?: boolean
      entries: MenuEntry[]
    }

export type AppMenuGroup = {
  id: string
  label?: string
  /** Normalized recursive entries shared by browser and native menu renderers. */
  entries: MenuEntry[]
}

type ActionMatch = { action: AppAction; score: number }

const IDE_MENU_GROUP_ORDER = ['File', 'Edit', 'View', 'Run', 'Build', 'Help'] as const

export function resolveActionValue<T>(value: ActionValue<T> | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : (value ?? fallback)
}

export function resolveActionGroups(action: AppAction): AppActionGroup[] {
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
      const actions = filtered.filter((entry): entry is AppAction => !('type' in entry))
      return { ...group, actions, entries: filtered }
    })
    .filter(group => group.actions.length > 0)
}

function groupEntries(group: AppActionGroup): AppActionEntry[] {
  return group.entries ?? group.actions
}

/**
 * Depth-first walk of an action and its submenu tree with cycle protection.
 * Leaf actions (no submenu) avoid allocating a `Set` or intermediate arrays;
 * returning `true` from `visit` stops traversal early.
 */
function walkActionTree(
  action: AppAction,
  ancestors: Set<AppAction> | null,
  visit: (action: AppAction) => boolean | void
): boolean {
  if (ancestors?.has(action)) return false
  if (visit(action) === true) return true
  const submenu = action.submenu
  if (!submenu) return false
  const groups = typeof submenu === 'function' ? submenu() : submenu
  if (groups.length === 0) return false
  const seen = ancestors ?? new Set<AppAction>()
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

function isCommandLeaf(action: AppAction): boolean {
  return !!action.run || !action.submenu
}

export function flattenActionGroups(groups: readonly AppActionGroup[]): AppAction[] {
  const out: AppAction[] = []
  const collect = (action: AppAction) => {
    out.push(action)
  }
  for (const group of groups) {
    for (const entry of groupEntries(group)) {
      if (!('type' in entry)) walkActionTree(entry, null, collect)
    }
  }
  return out
}

export function actionIsAvailable(action: AppAction, ctx: ActionContext): boolean {
  return (
    (!action.requiresEditorFocus || ctx.editorFocused !== false) &&
    (!action.when || action.when(ctx)) &&
    !resolveActionValue(action.disabled, false)
  )
}

/** Numeric zero is an empty count; a string such as '0' remains an intentional label. */
export function resolveActionBadge(action: Pick<AppActionCommon, 'badge'>): string | undefined {
  const value = resolveActionValue(action.badge, null)
  return value == null || value === 0 || value === '' ? undefined : String(value)
}

/** Resolve the same presentation for every UI surface. */
export function resolveAction(action: AppAction, ctx: ActionContext) {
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
export async function invokeAction(action: AppAction, ctx: ActionContext): Promise<boolean> {
  if (!action.run || !actionIsAvailable(action, ctx)) return false
  await action.run(ctx)
  return true
}

function menuEntryForAction(
  action: AppAction,
  ctx: ActionContext,
  surface: AppActionSurface = 'menu',
  ancestors?: AppAction[]
): MenuEntry | null {
  if (action.surfaces?.[surface] === false || ancestors?.includes(action)) return null
  const disabled = !actionIsAvailable(action, ctx)
  if (action.submenu) {
    const path = ancestors ?? []
    path.push(action)
    const entries = menuEntriesForGroups(resolveActionGroups(action), ctx, surface, path)
    path.pop()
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
  groups: AppActionGroup[],
  ctx: ActionContext,
  surface: AppActionSurface,
  ancestors: AppAction[]
): MenuEntry[] {
  const result: MenuEntry[] = []
  for (const group of groups) {
    const entries: MenuEntry[] = []
    for (const entry of groupEntries(group)) {
      if ('type' in entry) {
        if (entries.length > 0 && entries[entries.length - 1]?.type !== 'separator')
          entries.push({ type: 'separator' })
        continue
      }
      const menuEntry = menuEntryForAction(entry, ctx, surface, ancestors)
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
  groups: AppActionGroup[],
  ctx: ActionContext,
  surface: AppActionSurface = 'menu'
): MenuEntry[] {
  return menuEntriesForGroups(groups, ctx, surface, [])
}

/** Set on the keydown that completes a chord; a symbol property also reads through event proxies. */
const titleOrder = new Intl.Collator()

/** Resolves each title once, not once per comparison. */
function sortedByTitle(actions: readonly AppAction[]): AppAction[] {
  return actions
    .map(action => ({ action, title: resolveActionValue(action.title, '') }))
    .sort((left, right) => titleOrder.compare(left.title, right.title))
    .map(entry => entry.action)
}

/** The commands of every source's actions, walked once per change of those actions. */
type CommandIndex = {
  /** Every command, with those the menus keep from the palette; the first with an ID wins. */
  byId: ReadonlyMap<string, AppAction>
  /** The palette's commands, in the order of the sources. */
  commands: readonly AppAction[]
  /** Each menu's top-level actions, in the order of the menu bar. */
  menus: ReadonlyMap<string, AppAction[]>
  /** The commands that begin with a stroke, by `strokeId`; made for the first key pressed. */
  strokes: ReadonlyMap<string, AppAction[]> | undefined
}

function indexStrokes(commands: readonly AppAction[]) {
  const strokes = new Map<string, AppAction[]>()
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
  const sources = new Map<string, AppActionSource>()
  const [revision, setRevision] = createSignal(0)
  const publishRevision = () => runWithOwner(null, () => setRevision(previous => previous + 1))

  const index = createMemo((): CommandIndex => {
    void revision()
    trackKeybinds()
    const byId = new Map<string, AppAction>()
    const commands: AppAction[] = []
    const seen = new Set<string>()
    const menus = new Map<string, AppAction[]>(IDE_MENU_GROUP_ORDER.map(label => [label, []]))
    const visit = (action: AppAction) => {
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

  function registerSource(id: string, source: AppActionSource) {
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
  function visitGroupLeaves(visit: (action: AppAction) => boolean | void): void {
    const visitLeaf = (action: AppAction) => (isCommandLeaf(action) ? visit(action) : false)
    for (const source of sources.values()) {
      if (!source.groups) continue
      for (const group of source.groups()) {
        for (const entry of groupEntries(group)) {
          if (!('type' in entry) && walkActionTree(entry, null, visitLeaf)) return
        }
      }
    }
  }

  function get(id: string): AppAction | undefined {
    let found = index().byId.get(id)
    if (!found)
      visitGroupLeaves(action => {
        if (action.id !== id) return false
        found = action
        return true
      })
    return found
  }

  function list(): AppAction[] {
    const commands = [...index().commands]
    const seen = new Set(commands.map(action => action.id))
    visitGroupLeaves(action => {
      if (action.surfaces?.command === false || seen.has(action.id)) return
      seen.add(action.id)
      commands.push(action)
    })
    return sortedByTitle(commands)
  }

  function enabled(ctx: ActionContext): AppAction[] {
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

  function menuGroups(ctx: ActionContext): AppMenuGroup[] {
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
  ): AppAction[] {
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
    return found.length > 1 ? sortedByTitle(found) : found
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
