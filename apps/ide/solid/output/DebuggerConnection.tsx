import { MINECRAFT_LINK_PORT, type MinecraftLinkState } from '@salpland/protocol'
import { createSignal, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Field,
  IconButton,
  Input,
  NumberField,
  Popover,
  SegmentedControl,
  Select,
  Switch
} from '@salpland/ui'
import { MinecraftConnection } from '../minecraft/MinecraftConnection'
import { useOutput } from './OutputContext'
import type { DebuggerSettings } from './debuggerContracts'

export function DebuggerConnection() {
  const { state, current } = useOutput()
  const debug = () => state().debugger
  const [open, setOpen] = createSignal(false)
  const update = (patch: Partial<DebuggerSettings>) =>
    current()?.debugger.settings(state().revision, patch)
  return (
    <Popover
      open={open()}
      onOpenChange={setOpen}
      ariaLabel="Debugger connection settings"
      placement="bottom-end"
      disabled={debug().status !== 'idle'}
      renderTrigger={attributes => (
        <IconButton
          {...attributes}
          variant="ghost"
          size="sm"
          icon="settings-2"
          label="Connection"
          disabled={debug().status !== 'idle'}
        />
      )}
    >
      <div class="flex w-80 max-w-full flex-col gap-3 p-1">
        <Field label="Connection" size="sm">
          <Select
            size="sm"
            value={debug().mode}
            onValueChange={value => {
              if (value === 'listen' || value === 'attach') update({ mode: value })
            }}
            options={[
              { value: 'listen', label: 'Minecraft connects to Salp (recommended)' },
              { value: 'attach', label: 'Salp connects to Minecraft' }
            ]}
          />
        </Field>
        <Show when={debug().mode === 'listen' && debug().bindHost === '0.0.0.0'}>
          <Field label="This computer’s network address" size="sm">
            <Input
              size="sm"
              value={debug().connectHost}
              onValueChange={connectHost => update({ connectHost })}
              placeholder={debug().lanAddress ?? '192.168.1.20'}
            />
          </Field>
        </Show>
        <Show when={debug().mode === 'attach'}>
          <Field label="Minecraft address" size="sm">
            <Input
              size="sm"
              value={debug().host}
              onValueChange={host => update({ host })}
              placeholder="localhost"
            />
          </Field>
        </Show>
        <Show when={debug().mode === 'attach'}>
          <Field label="Port" size="sm">
            <NumberField
              size="sm"
              ariaLabel="Debugger port"
              value={debug().port}
              onValueChange={port => {
                if (port !== null) update({ port })
              }}
              min={1}
              max={65535}
            />
          </Field>
        </Show>
        <Switch
          size="sm"
          label="Build development scripts first"
          checked={debug().buildFirst}
          onCheckedChange={buildFirst => update({ buildFirst })}
        />
        <Show when={debug().mode === 'attach' || debug().bindHost === '0.0.0.0'}>
          <p class="text-xs leading-relaxed text-[var(--salp-text-muted)]">
            {'Dedicated servers need '}
            <code>
              {debug().mode === 'listen'
                ? 'allow-outbound-script-debugging=true'
                : 'allow-inbound-script-debugging=true'}
            </code>
            {` in server.properties. Allow port ${debug().mode === 'listen' ? MINECRAFT_LINK_PORT : debug().port} through the ${debug().mode === 'listen' ? 'Salp' : 'Minecraft'} computer’s firewall.`}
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
  class?: string
}) {
  const { state, current } = useOutput()
  const debug = () => state().debugger
  const remote = () => debug().bindHost === '0.0.0.0'
  return (
    <section
      aria-label="Minecraft"
      class={[
        'flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] p-3',
        props.class
      ]}
    >
      <div class="flex items-center gap-2">
        <SegmentedControl
          label="Where Minecraft runs"
          class="min-w-0"
          disabled={debug().status !== 'idle'}
          value={debug().bindHost}
          onValueChange={bindHost => current()?.debugger.settings(state().revision, { bindHost })}
          options={[
            { value: '127.0.0.1', label: 'This computer', icon: 'monitor' },
            { value: '0.0.0.0', label: 'Another device', icon: 'smartphone' }
          ]}
        />
        <span class="flex-1" />
        {props.settings}
      </div>
      <MinecraftConnection
        minecraft={{ ...debug().minecraft, link: props.link ?? debug().minecraft.link }}
        connected={!remote() && debug().minecraft.connected ? props.connected : null}
        remoteCommand={remote() ? debug().remoteCommand : null}
        onSetUp={() => void current()?.debugger.setUpMinecraft()}
        onUnlock={passcode => current()?.debugger.unlockMinecraft(passcode)}
        onCopy={async text => {
          if (!(await current()?.copy(state().revision, text))) throw new Error('Not copied')
        }}
      />
      <Show when={debug().minecraft.error}>
        {message => (
          <p role="alert" class="text-xs text-[var(--salp-danger)]">
            {message()}
          </p>
        )}
      </Show>
    </section>
  )
}
