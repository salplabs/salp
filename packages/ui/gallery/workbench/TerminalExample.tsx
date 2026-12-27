import { createSignal } from 'solid-js'
import { Button, Card, Terminal, type TerminalController, ToggleButton } from '@salpland/ui'

/** Gallery-only demo; the host owns transcript content and input admission. */
export function TerminalExample() {
  const [readonly, setReadonly] = createSignal(false)
  const [controller, setController] = createSignal<TerminalController | null>(null)
  const seed = (view = controller()) => {
    if (!view) return
    view.reset()
    view.writeln('\x1b[1;32mSalp\x1b[0m terminal — powered by \x1b[36mxterm.js\x1b[0m')
    view.writeln('Type below, or append sample output.')
    view.write('$ ')
  }
  return (
    <Card
      class="col-span-full"
      title="Terminal"
      description="Lazy-loaded xterm.js surface. The component owns presentation; callers stream bytes and handle input."
    >
      <div class="mb-3 flex flex-wrap items-center gap-2">
        <Button size="sm" icon="play" disabled={!controller()} onClick={() => seed()}>
          Seed output
        </Button>
        <Button
          size="sm"
          icon="plus"
          disabled={!controller()}
          onClick={() => controller()?.writeln(`\x1b[33mevent\x1b[0m ${Date.now()}`)}
        >
          Append line
        </Button>
        <Button
          size="sm"
          icon="eraser"
          disabled={!controller()}
          onClick={() => controller()?.clear()}
        >
          Clear
        </Button>
        <ToggleButton size="sm" pressed={readonly()} onPressedChange={setReadonly} icon="lock">
          Readonly
        </ToggleButton>
      </div>
      <Terminal
        ariaLabel="Example terminal"
        readonly={readonly()}
        class="h-56 rounded-md border border-[var(--salp-border)]"
        onReady={next => {
          seed(next)
          setController(next)
        }}
        onData={data => {
          const view = controller()
          if (readonly() || !view) return
          if (data === '\r') {
            view.write('\r\n$ ')
            return
          }
          if (data === '\u007f') {
            view.write('\b \b')
            return
          }
          view.write(data)
        }}
      />
    </Card>
  )
}
