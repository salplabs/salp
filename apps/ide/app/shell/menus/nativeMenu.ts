import { createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'
import type { NativeMenuEntry, NativeMenuGroup } from '@salplabs/ide-runtime/protocol'

import {
  resolveAction,
  resolveActionValue,
  type ActionContext,
  type ActionKeybind,
  type AppMenuGroup,
  type MenuEntry,
  type ActionRegistry
} from '../actions/actions'
import { compactKeybind, resolveKeybinds, trackKeybinds } from '../actions/keybinds'
import { isMacPlatform } from '../actions/keyboard'
import { createNativeMenuSync } from './nativeMenuSync'
import { afterFirstPaint } from '~/shared/afterFirstPaint'

type NativeMenuServices = {
  shell: {
    actionContext(): ActionContext
    appActions: { registry: Pick<ActionRegistry, 'menuGroups'> }
    restorePhase?(): 'idle' | 'opening' | 'tabs'
  }
  library: { workspace: { runtimeKind(): string } }
}

export function nativeAccelerator(
  bind: ActionKeybind | undefined,
  mac: boolean
): string | undefined {
  // Native menus have no two-stroke accelerators.
  if (!bind || bind.second) return undefined
  const modifiers = [
    bind.primary ? (mac ? 'Cmd' : 'Ctrl') : undefined,
    bind.alt ? 'Alt' : undefined,
    bind.shift ? 'Shift' : undefined
  ].filter(Boolean)
  const special: Record<string, string> = {
    space: 'Space',
    delete: 'Delete',
    backspace: 'Backspace',
    enter: 'Enter',
    escape: 'Esc',
    pageup: 'PageUp',
    pagedown: 'PageDown',
    ',': 'Comma'
  }
  const key =
    special[bind.key.toLowerCase()] ?? (bind.key.length === 1 ? bind.key.toUpperCase() : bind.key)
  return [...modifiers, key].join('+')
}

/** The visible menu and native menu resolve the same canonical action registry. */
export function nativeMenuGroups(
  groups: AppMenuGroup[],
  context: ActionContext,
  mac: boolean
): NativeMenuGroup[] {
  const entries = (items: MenuEntry[]): NativeMenuEntry[] =>
    items.map((entry): NativeMenuEntry => {
      if (entry.type === 'separator') return entry
      if (entry.type === 'submenu')
        return {
          type: 'submenu',
          label: entry.label,
          icon: entry.icon,
          enabled: !entry.disabled,
          entries: entries(entry.entries)
        }
      const resolved = resolveAction(entry.action, context)
      const nativeEdit =
        (context.inputFocused ||
          (context.browserCopyAvailable && entry.action.id === 'work.copy') ||
          (context.browserPasteAvailable && entry.action.id === 'work.paste')) &&
        mac &&
        !resolved.disabled &&
        [
          'work.undo',
          'work.redo',
          'work.cut',
          'work.copy',
          'work.paste',
          'work.selectAll'
        ].includes(entry.action.id)
      const keybinds = resolveKeybinds(entry.action)
      const single = keybinds.find(bind => !bind.second)
      const chord = single ? undefined : keybinds[0]
      const title = resolveActionValue(entry.action.title, '')
      return {
        type: 'action',
        id: nativeEdit ? `salp:native-edit:${entry.action.id.slice(5)}` : entry.action.id,
        // Like VS Code, a chord the menu cannot bind is shown in the title.
        title: chord ? `${title} [${compactKeybind(chord, mac)}]` : title,
        icon: resolveActionValue(entry.action.icon, undefined),
        accelerator: nativeAccelerator(single, mac),
        enabled: !resolved.disabled,
        checked: resolved.pressed
      }
    })
  return groups.map(group => ({ label: group.label ?? group.id, entries: entries(group.entries) }))
}

// A restore stuck on slow storage must not leave the app without its menu.
const RESTORE_WAIT_MS = 2000
/** How long the menu waits for more changes, and the least time between two rebuilds. */
const MENU_DELAY_MS = 30
const MENU_INTERVAL_MS = 500

export function useNativeMenu(services: NativeMenuServices) {
  const sync = createNativeMenuSync({
    async load() {
      return (await import('@salplabs/ide-runtime/desktop')).updateNativeMenu
    },
    onError(cause) {
      console.error('[salp] Failed to synchronize the native menu.', cause)
    }
  })
  // Every step of the initial restore changes what is available, so resolve actions once it settled.
  const [waited, setWaited] = createSignal(false)
  const timer = setTimeout(() => setWaited(true), RESTORE_WAIT_MS)
  const enabled = () =>
    services.library.workspace.runtimeKind() === 'tauri' &&
    isMacPlatform() &&
    (waited() || (services.shell.restorePhase?.() ?? 'idle') === 'idle')
  const painted = afterFirstPaint(enabled)
  const active = createMemo(() => painted() && enabled())
  // Typing changes what Undo, Save and the like may do. The menu bar shows it a moment later, in a
  // task of its own: a rebuild asks every action, which a frame has no time for.
  const [due, setDue] = createSignal(0)
  let wanted = true
  let rebuild: ReturnType<typeof setTimeout> | undefined
  let builtAt = -Infinity
  const menus = createMemo<NativeMenuGroup[] | null>(previous => {
    void due()
    if (!active()) return null
    if (!wanted) {
      rebuild ??= setTimeout(
        () => {
          rebuild = undefined
          wanted = true
          setDue(count => count + 1)
        },
        Math.max(MENU_DELAY_MS, builtAt + MENU_INTERVAL_MS - performance.now())
      )
      return previous ?? null
    }
    wanted = false
    builtAt = performance.now()
    trackKeybinds()
    const context = services.shell.actionContext()
    void context.actionRevision
    return nativeMenuGroups(services.shell.appActions.registry.menuGroups(context), context, true)
  })
  createEffect(menus, groups => {
    if (groups) sync.request(groups)
  })
  onCleanup(() => {
    clearTimeout(timer)
    clearTimeout(rebuild)
    sync.dispose()
  })
}
