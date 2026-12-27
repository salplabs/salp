import { createMemo, Show } from 'solid-js'
import { Button, SidebarNotice, Window } from '@salpland/ui'
import type { DeviceQr } from '@salpland/protocol'
import type { DeviceModel } from './deviceContracts'
import { CopyLine } from './CopyLine'
import { useWindowModel } from './useWindowModel'

/** Send to Device: the page phones download the Development Export from. */
export function DeviceLinkWindow(props: { model: DeviceModel }) {
  const state = useWindowModel(() => props.model)
  const commands = () => props.model.commands
  const status = () => state().status
  return (
    <Window
      open={state().open}
      busy={state().busy}
      title="Send to Device"
      icon="smartphone"
      description="Test the development build on a phone or tablet on this network."
      onOpenChange={open => {
        if (!open) commands().close()
      }}
    >
      <div class="space-y-5">
        <Show when={state().error}>
          {message => <SidebarNotice tone="danger">{message()}</SidebarNotice>}
        </Show>
        <section class="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
          <Show
            when={status().qr}
            fallback={
              <div class="flex size-40 shrink-0 items-center justify-center rounded-md border border-[var(--salp-border)] text-xs text-[var(--salp-text-muted)]">
                {state().busy ? 'Preparing…' : status().running ? 'No network' : 'Not running'}
              </div>
            }
          >
            {qr => <QrCode qr={qr()} label="Address of the download page" />}
          </Show>
          <div class="min-w-0 flex-1 space-y-2">
            <p class="text-sm">
              Scan the code with the device’s camera, or open the address in its browser. Tap the
              file, then open it with Minecraft.
            </p>
            <Show when={status().running && !status().url && !state().busy}>
              <SidebarNotice tone="warning">
                This computer has no network address, so other devices can’t reach it. Connect to
                Wi-Fi or Ethernet, then reopen Send to Device.
              </SidebarNotice>
            </Show>
            <Show when={status().url}>
              {url => (
                <CopyLine
                  text={url()}
                  label="Copy address"
                  onCopy={text => commands().copy(text)}
                />
              )}
            </Show>
            <Show when={status().export}>
              {exported => (
                <p class="text-xs text-[var(--salp-text-muted)]">
                  {`Offering ${exported()
                    .files.map(file => file.name)
                    .join(
                      ', '
                    )}. Builds you start update it; the page shows newer builds from saves and exports them when asked.`}
                </p>
              )}
            </Show>
          </div>
        </section>
        <div class="flex justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={!status().running}
            onClick={() => commands().stop()}
          >
            Stop
          </Button>
          <Button size="sm" tone="primary" onClick={() => commands().close()}>
            Done
          </Button>
        </div>
      </div>
    </Window>
  )
}

/** A QR code drawn as one path; a quiet zone of four modules keeps it scannable. */
function QrCode(props: { qr: DeviceQr; label: string }) {
  const path = createMemo(() => {
    const { size, modules } = props.qr
    let d = ''
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) if (modules[y * size + x] === '1') d += `M${x} ${y}h1v1h-1z`
    return d
  })
  const extent = () => props.qr.size + 8
  return (
    <svg
      role="img"
      aria-label={props.label}
      viewBox={`-4 -4 ${extent()} ${extent()}`}
      class="size-40 shrink-0 rounded-md bg-white"
      shape-rendering="crispEdges"
    >
      <path d={path()} fill="black" />
    </svg>
  )
}
