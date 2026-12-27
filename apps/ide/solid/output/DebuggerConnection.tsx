import { MINECRAFT_LINK_PORT } from '@salpland/protocol'
import { createSignal, Show } from 'solid-js'
import { Button, Field, Input, NumberField, Popover, Select, Switch } from '@salpland/ui'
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
        <Button
          {...attributes}
          variant="ghost"
          size="sm"
          icon="settings-2"
          disabled={debug().status !== 'idle'}
        >
          Connection
        </Button>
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
        <Show when={debug().mode === 'listen'}>
          <Field label="Where is Minecraft running?" size="sm">
            <Select
              size="sm"
              value={debug().bindHost}
              onValueChange={value => {
                if (value === '127.0.0.1' || value === '0.0.0.0') update({ bindHost: value })
              }}
              options={[
                { value: '127.0.0.1', label: 'On this computer' },
                { value: '0.0.0.0', label: 'On another device or server' }
              ]}
            />
          </Field>
        </Show>
        <Show when={debug().mode === 'listen' && debug().bindHost === '0.0.0.0'}>
          <Field label="This computer’s network address" size="sm">
            <Input
              size="sm"
              value={debug().connectHost}
              onValueChange={connectHost => update({ connectHost })}
              placeholder="192.168.1.20"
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
