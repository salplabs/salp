/**
 * Passive, contextual keyboard guidance contributed by the active editor tab.
 *
 * Providers are intentionally tab-local: a hidden split or inactive tab must
 * never leave stale controls in the global IDE footer.
 */
import type { ActionKeybind } from '~/shell/actions/actions'
import { displayKeybindParts, resolveKeybind } from '~/shell/actions/keybinds'

export type FooterHint = {
  id: string
  label: string
  /** Literal keys for gestures no action owns (drags, wheel, raw key handlers). */
  keys?: string[]
  /** Keybind shared with the action that performs this; rendered through the user's current binding. */
  keybind?: ActionKeybind
  /** Action id whose user override applies to `keybind`; defaults to the hint id. */
  keybindId?: string
  priority?: number
  icon?: string
  /** Section in the controls dialog; hints without one describe the active tool. */
  group?: string
}

export type FooterHintProvider = () => readonly FooterHint[]

export type FooterHintApi = {
  register: (provider: FooterHintProvider) => () => void
  invalidate: () => void
  get: () => FooterHint[]
}

/** The one place keybind-backed hints turn into display keys. */
function hintKeys(hint: FooterHint): string[] | undefined {
  if (hint.keybind) {
    const binding = resolveKeybind({ id: hint.keybindId ?? hint.id, defaultKeybind: hint.keybind })
    if (binding) return displayKeybindParts(binding)
  }
  return hint.keys ? [...hint.keys] : undefined
}

export function createFooterHintApi(onChange?: () => void): FooterHintApi {
  let nextProviderId = 0
  const providers = new Map<number, FooterHintProvider>()

  function get(): FooterHint[] {
    const hints: Array<FooterHint & { order: number }> = []
    const seen = new Set<string>()

    for (const provider of providers.values()) {
      for (const hint of provider()) {
        if (!hint || !hint.id || seen.has(hint.id)) continue
        seen.add(hint.id)
        hints.push({
          ...hint,
          keys: hintKeys(hint),
          order: hints.length
        })
      }
    }

    hints.sort(
      (left, right) => (right.priority ?? 0) - (left.priority ?? 0) || left.order - right.order
    )
    return hints.map(({ order: _order, ...hint }) => hint)
  }

  return {
    register(provider) {
      const id = nextProviderId++
      providers.set(id, provider)
      onChange?.()
      return () => {
        if (!providers.delete(id)) return
        onChange?.()
      }
    },
    invalidate() {
      onChange?.()
    },
    get
  }
}
