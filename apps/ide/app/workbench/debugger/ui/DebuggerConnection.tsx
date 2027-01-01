import { MINECRAFT_LINK_PORT, type MinecraftLinkState } from '@salplabs/protocol'
import { createSignal, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Button,
  Field,
  IconButton,
  Input,
  NumberField,
  Popover,
  SegmentedControl,
  Select,
  Switch,
  classes
} from '@salplabs/ui'
import { MinecraftConnection, type MinecraftState } from '~/minecraft/ui/MinecraftConnection'
import { useOutput } from '~/workbench/output/ui/OutputContext'
import { useDebugger } from './useDebugger'

export function RejoinWorld(props: { onRejoin(): void }) {
  return (
    <Button size="sm" tone="primary" onClick={() => props.onRejoin()}>
      Rejoin world
    </Button>
  )
}

export function DebuggerConnection() {
  const debug = useDebugger()
  const [open, setOpen] = createSignal(false)
  return (
    <Popover
      open={open()}
      onOpenChange={setOpen}
      ariaLabel="Debugger connection settings"
      placement="bottom-end"
      disabled={debug.status() !== 'idle'}
      renderTrigger={attributes => (
        <IconButton
          {...attributes}
          variant="ghost"
          size="sm"
          icon="settings-2"
          label="Connection"
          disabled={debug.status() !== 'idle'}
        />
      )}
    >
      <div class="flex w-80 max-w-full flex-col gap-3 p-1">
        <Field label="Connection" size="sm">
          <Select
            size="sm"
            value={debug.mode()}
            onValueChange={value => {
              if (value === 'listen' || value === 'attach') debug.configureSettings({ mode: value })
            }}
            options={[
              { value: 'listen', label: 'Minecraft connects to Salp (recommended)' },
              { value: 'attach', label: 'Salp connects to Minecraft' }
            ]}
          />
        </Field>
        <Show when={debug.mode() === 'listen' && debug.bindHost() === '0.0.0.0'}>
          <Field label="This computer’s network address" size="sm">
            <Input
              size="sm"
              value={debug.connectHost()}
              onValueChange={connectHost => debug.configureSettings({ connectHost })}
              placeholder={debug.lanAddress() ?? '192.168.1.20'}
            />
          </Field>
        </Show>
        <Show when={debug.mode() === 'attach'}>
          <Field label="Minecraft address" size="sm">
            <Input
              size="sm"
              value={debug.host()}
              onValueChange={host => debug.configureSettings({ host })}
              placeholder="localhost"
            />
          </Field>
          <Field label="Port" size="sm">
            <NumberField
              size="sm"
              ariaLabel="Debugger port"
              value={debug.port()}
              onValueChange={port => {
                if (port !== null && Number.isInteger(port)) debug.configureSettings({ port })
              }}
              min={1}
              max={65535}
            />
          </Field>
        </Show>
        <Switch
          size="sm"
          label="Build development scripts first"
          checked={debug.buildFirst()}
          onCheckedChange={buildFirst => debug.configureSettings({ buildFirst })}
        />
        <Show when={debug.mode() === 'attach' || debug.bindHost() === '0.0.0.0'}>
          <p class="text-xs leading-relaxed text-[var(--salp-text-muted)]">
            {'Dedicated servers need '}
            <code>
              {debug.mode() === 'listen'
                ? 'allow-outbound-script-debugging=true'
                : 'allow-inbound-script-debugging=true'}
            </code>
            {` in server.properties. Allow port ${debug.mode() === 'listen' ? MINECRAFT_LINK_PORT : debug.port()} through the ${debug.mode() === 'listen' ? 'Salp' : 'Minecraft'} computer’s firewall.`}
          </p>
        </Show>
      </div>
    </Popover>
  )
}

/**
 * Minecraft and how to connect it, for the debugger and Performance. They share
 * the choice where it runs.
 */
export function MinecraftCard(props: {
  /** What a waiting debugger sees. */
  link?: MinecraftLinkState | null
  /** What a connected world does next. */
  connected: string
  /** Settings beside the choice. */
  settings?: JSX.Element
  /** When another process holds the connection. */
  handover?: JSX.Element
  class?: string
}) {
  const debug = useDebugger()
  const { minecraft, copy, run } = useOutput()
  const remote = () => debug.bindHost() === '0.0.0.0'
  const state: MinecraftState = {
    get link() {
      return props.link ?? minecraft.link()
    },
    get setup() {
      return minecraft.setup()
    },
    get games() {
      return minecraft.games()
    }
  }
  return (
    <section
      aria-label="Minecraft"
      class={classes(
        'flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] p-3',
        props.class
      )}
    >
      <div class="flex items-center gap-2">
        <SegmentedControl
          label="Where Minecraft runs"
          class="min-w-0"
          disabled={debug.status() !== 'idle'}
          value={debug.bindHost()}
          onValueChange={bindHost => debug.configureSettings({ bindHost })}
          options={[
            { value: '127.0.0.1', label: 'This computer', icon: 'monitor' },
            { value: '0.0.0.0', label: 'Another device', icon: 'smartphone' }
          ]}
        />
        <span class="flex-1" />
        {props.settings}
      </div>
      {props.handover ?? (
        <MinecraftConnection
          minecraft={state}
          connected={!remote() && minecraft.connected() ? props.connected : null}
          remoteCommand={remote() ? debug.remoteCommand() : null}
          onSetUp={() => run(minecraft.setUp)}
          onUnlock={passcode => run(() => minecraft.unlock(passcode))}
          onCopy={async text => {
            if (!(await copy(text))) throw new Error('Not copied')
          }}
        />
      )}
      <Show when={minecraft.error()}>
        {message => (
          <p role="alert" class="text-xs text-[var(--salp-danger)]">
            {message()}
          </p>
        )}
      </Show>
    </section>
  )
}
