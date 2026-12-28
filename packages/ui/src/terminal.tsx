import { createEffect, createSignal, onSettled, Show, untrack } from 'solid-js'
import type { ITerminalOptions, Terminal as XTerm } from '@xterm/xterm'
import type { FitAddon as FitAddonType } from '@xterm/addon-fit'
import { writeClipboardText } from './clipboard'
import { LoadingState } from './loading'
import { classes } from './classes'

export type TerminalController = {
  write: (data: string | Uint8Array) => void
  writeln: (data: string | Uint8Array) => void
  clear: () => void
  reset: () => void
  focus: () => void
  fit: () => void
  /** Underlying xterm instance once ready; prefer the methods above. */
  raw: () => XTerm | null
}

export type TerminalProps = {
  ariaLabel?: string
  class?: string
  /** Inactive retained views skip fit and focus work. */
  active?: boolean
  /** When true, the terminal ignores keyboard input (display / scroll only). */
  readonly?: boolean
  options?: ITerminalOptions
  /** GPU renderer, on by default; pass `false` to force xterm's DOM renderer. Theme colors are hex so the WebGL palette parses them. */
  webgl?: boolean
  onData?: (data: string) => void
  onReady?: (controller: TerminalController) => void
  onLoadError?: (error: unknown) => void
  terminalRef?: (element: HTMLDivElement) => void
}

type XtermModule = {
  Terminal: typeof import('@xterm/xterm').Terminal
  FitAddon: typeof import('@xterm/addon-fit').FitAddon
  WebglAddon: typeof import('@xterm/addon-webgl').WebglAddon
}

let xtermModule: Promise<XtermModule> | null = null

/** Demand-load xterm and its CSS once for the whole document. */
export function loadXterm(): Promise<XtermModule> {
  xtermModule ??= Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/addon-webgl'),
    import('@xterm/xterm/css/xterm.css')
  ]).then(([xterm, fit, webgl]) => ({
    Terminal: xterm.Terminal,
    FitAddon: fit.FitAddon,
    WebglAddon: webgl.WebglAddon
  }))
  return xtermModule
}

let probe: CanvasRenderingContext2D | null | undefined

/** xterm's renderers only parse hex/rgb; theme tokens are oklch()/color-mix(), so resolve them to hex first. */
function normalizeColor(value: string, fallback: string): string {
  if (/^#[0-9a-f]{3,8}$/i.test(value)) return value
  probe ??=
    typeof document === 'undefined'
      ? null
      : document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  if (!probe) return fallback
  probe.clearRect(0, 0, 1, 1)
  probe.fillStyle = fallback
  probe.fillStyle = value
  probe.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data
  const hex = (n: number) => n.toString(16).padStart(2, '0')
  return `#${hex(r!)}${hex(g!)}${hex(b!)}${a === 255 ? '' : hex(a!)}`
}

function readColor(element: HTMLElement, property: string, fallback: string): string {
  const value = getComputedStyle(element).getPropertyValue(property).trim()
  return value ? normalizeColor(value, fallback) : fallback
}

function themeFromHost(element: HTMLElement): NonNullable<ITerminalOptions['theme']> {
  return {
    background: readColor(element, '--salp-surface', '#0f0f0f'),
    foreground: readColor(element, '--salp-text', '#e5e5e5'),
    cursor: readColor(element, '--salp-accent', '#f97316'),
    cursorAccent: readColor(element, '--salp-surface', '#0f0f0f'),
    selectionBackground: readColor(element, '--salp-surface-accented', '#404040'),
    selectionForeground: readColor(element, '--salp-text-highlighted', '#ffffff'),
    black: '#1c1917',
    red: readColor(element, '--salp-danger', '#ef4444'),
    green: readColor(element, '--salp-success', '#22c55e'),
    yellow: readColor(element, '--salp-warning', '#eab308'),
    blue: readColor(element, '--salp-info', '#3b82f6'),
    magenta: '#c084fc',
    cyan: '#22d3ee',
    white: '#e7e5e4',
    brightBlack: '#78716c',
    brightRed: '#f87171',
    brightGreen: '#4ade80',
    brightYellow: '#facc15',
    brightBlue: '#60a5fa',
    brightMagenta: '#e879f9',
    brightCyan: '#67e8f9',
    brightWhite: '#fafaf9'
  }
}

/** Outside macOS, Ctrl+C doubles as copy: with a selection it copies instead of reaching the session as an interrupt. */
function copiesSelection(event: KeyboardEvent): boolean {
  if (event.type !== 'keydown' || event.key.toLowerCase() !== 'c') return false
  if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
  return !/Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)
}

/**
 * An xterm.js viewport that lazy-loads the library on first mount.
 * The host owns session I/O; this component only presents a terminal surface.
 */
export function Terminal(props: TerminalProps) {
  const [status, setStatus] = createSignal<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = createSignal<string | null>(null)
  let host: HTMLDivElement | undefined
  // Mutable bag so controller methods keep working across reactive parent updates.
  const session = {
    term: null as XTerm | null,
    fit: null as FitAddonType | null,
    data: null as { dispose: () => void } | null,
    disposed: false,
    onData: props.onData as ((data: string) => void) | undefined
  }

  const controller = (): TerminalController => ({
    write: data => {
      session.term?.write(data)
    },
    writeln: data => {
      session.term?.writeln(data)
    },
    clear: () => {
      session.term?.clear()
    },
    reset: () => {
      session.term?.reset()
    },
    focus: () => {
      if (props.active !== false && !props.readonly) session.term?.focus()
    },
    fit: () => {
      if (!session.term || !session.fit || props.active === false) return
      try {
        session.fit.fit()
      } catch {
        /* open() may race an empty box */
      }
    },
    raw: () => session.term
  })

  const applyTheme = () => {
    if (!session.term || !host) return
    session.term.options.theme = themeFromHost(host)
  }

  createEffect(
    () => props.onData,
    handler => {
      session.onData = handler
    }
  )
  createEffect(
    () => props.readonly,
    readonly => {
      if (session.term) session.term.options.disableStdin = readonly === true
    }
  )
  createEffect(
    () => props.active,
    active => {
      if (active !== false) untrack(() => controller().fit())
    }
  )

  onSettled(() => {
    session.disposed = false
    const element = host
    if (!element) return
    let observer: ResizeObserver | undefined
    let themeObserver: MutationObserver | undefined
    let stopScheme: (() => void) | undefined
    let alive = true
    let selectionVersion = 0
    const invalidateSelection = () => {
      selectionVersion++
    }
    void loadXterm()
      .then(({ Terminal: XTerminal, FitAddon, WebglAddon }) => {
        if (session.disposed || !alive || !host) return
        const instance = new XTerminal({
          allowProposedApi: true,
          convertEol: true,
          cursorBlink: props.readonly !== true,
          disableStdin: props.readonly === true,
          fontFamily:
            'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
          fontSize: 12,
          lineHeight: 1.35,
          scrollback: 5000,
          theme: themeFromHost(host),
          ...props.options
        })
        const fit = new FitAddon()
        instance.loadAddon(fit)
        instance.open(host)
        // The WebGL renderer must attach after open(); the DOM renderer remains the fallback.
        if (props.webgl !== false) {
          try {
            const gl = new WebglAddon()
            gl.onContextLoss(() => gl.dispose())
            instance.loadAddon(gl)
          } catch {
            /* no WebGL: keep the DOM renderer */
          }
        }
        // xterm skips the change event when a user selects the same range again.
        element.addEventListener('mousedown', invalidateSelection, true)
        instance.onSelectionChange(invalidateSelection)
        instance.attachCustomKeyEventHandler(event => {
          if (!copiesSelection(event) || !instance.hasSelection()) return true
          const version = selectionVersion
          const range = instance.getSelectionPosition()
          const text = instance.getSelection()
          void writeClipboardText(text).then(
            () => {
              if (!alive || version !== selectionVersion || !range) return
              // During a drag xterm can move the selection before reporting the change.
              const current = instance.getSelectionPosition()
              if (
                current &&
                current.start.x === range.start.x &&
                current.start.y === range.start.y &&
                current.end.x === range.end.x &&
                current.end.y === range.end.y &&
                instance.getSelection() === text
              )
                instance.clearSelection()
            },
            () => undefined // Leave the selection available for another copy attempt.
          )
          event.preventDefault()
          return false
        })
        session.data = instance.onData(data => session.onData?.(data))
        session.term = instance
        session.fit = fit
        try {
          fit.fit()
        } catch {
          /* ignore empty first layout */
        }
        setStatus('ready')
        props.onReady?.(controller())
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(() => {
            if (props.active === false) return
            applyTheme()
            try {
              fit.fit()
            } catch {
              /* ignore */
            }
          })
          observer.observe(element)
        }
        // xterm paints its own canvas colors; follow light/dark switches of the host theme.
        const scheme =
          typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : undefined
        scheme?.addEventListener('change', applyTheme)
        themeObserver =
          typeof MutationObserver === 'function' ? new MutationObserver(applyTheme) : undefined
        themeObserver?.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class', 'data-theme', 'style']
        })
        stopScheme = () => scheme?.removeEventListener('change', applyTheme)
      })
      .catch(cause => {
        if (session.disposed || !alive) return
        const message = cause instanceof Error ? cause.message : String(cause)
        setError(message)
        setStatus('error')
        props.onLoadError?.(cause)
      })
    return () => {
      alive = false
      element.removeEventListener('mousedown', invalidateSelection, true)
      session.disposed = true
      observer?.disconnect()
      themeObserver?.disconnect()
      stopScheme?.()
      session.data?.dispose()
      session.data = null
      session.term?.dispose()
      session.term = null
      session.fit = null
    }
  })

  return (
    <div
      role="group"
      aria-label={props.ariaLabel ?? 'Terminal'}
      data-salp-terminal
      data-status={status()}
      class={classes(
        'salp-terminal relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--salp-surface)] py-1.5 ps-3 pe-1',
        props.class
      )}
    >
      <Show when={status() === 'loading'}>
        <LoadingState
          variant="fill"
          label="Loading terminal…"
          class="absolute inset-0 z-10 bg-[var(--salp-surface)]"
        />
      </Show>
      <Show when={status() === 'error'}>
        <LoadingState
          variant="fill"
          label="Terminal failed to load"
          description={error()}
          class="absolute inset-0 z-10 bg-[var(--salp-surface)]"
        />
      </Show>
      <div
        ref={element => {
          host = element
          props.terminalRef?.(element)
        }}
        class="salp-terminal-host h-full min-h-0 w-full min-w-0 flex-1 [&_.xterm]:h-full [&_.xterm-viewport]:overflow-auto! [&_.xterm-viewport]:bg-transparent! [&_.xterm-screen]:bg-transparent!"
      />
    </div>
  )
}
