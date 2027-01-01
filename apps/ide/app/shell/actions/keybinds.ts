import { createSignal } from '@solidjs/signals'
import type { ActionKeybind, IdeAction, KeybindStroke } from './actions'
import { CHORD_SEPARATOR, keyboardCombo, keyboardKey } from '@salplabs/ui'
import { isMacPlatform, normalizeKeyboardShortcut } from './keyboard'
import { browserStorage, readStored, removeStored, writeStored } from '~/shared/persistentStorage'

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
    if (!Array.isArray(parsed)) return undefined
    const keybinds = parsed.map(normalizeKeybind)
    if (keybinds.every(bind => bind !== undefined)) return keybinds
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

function normalizeStroke(value: unknown): KeybindStroke | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.key !== 'string') return undefined

  const bind: KeybindStroke = { key: record.key }
  if (typeof record.primary === 'boolean') bind.primary = record.primary
  if (typeof record.shift === 'boolean') bind.shift = record.shift
  if (typeof record.alt === 'boolean') bind.alt = record.alt
  return bind
}

const [keybindRevision, setKeybindRevision] = createSignal(0, { ownedWrite: true })
if (typeof window !== 'undefined') {
  window.addEventListener(KEYBIND_CHANGE_EVENT, () => setKeybindRevision(count => count + 1))
  // Another window changed a shortcut, or cleared the storage.
  window.addEventListener('storage', ({ key }) => {
    if (key !== null && !key.startsWith(KEYBIND_STORAGE_PREFIX)) return
    keybindOverrides.clear()
    window.dispatchEvent(new Event(KEYBIND_CHANGE_EVENT))
  })
}

/** Makes the reactive scope that calls it follow the user's shortcuts. */
export function trackKeybinds() {
  void keybindRevision()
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

const strokeId = (modifiers: number, key: string) => modifiers + key
export const bindStrokeId = (bind: KeybindStroke) =>
  strokeId(packModifiers(!!bind.primary, !!bind.shift, !!bind.alt), bind.key.toLowerCase())

/** The stroke that a shortcut must begin with to match the keys. */
export const firstStroke = (pressed: PressedKeys) =>
  pressed.first ? bindStrokeId(pressed.first) : strokeId(pressed.modifiers, pressed.key)
