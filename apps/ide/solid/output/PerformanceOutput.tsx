import { createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import type { PerformanceRequest } from './debuggerContracts'
import { Button, Empty, Icon, MetricTable, Select, TimeSeriesChart } from '@salpland/ui'
import { MinecraftPlace, MinecraftSteps } from './DebuggerConnection'
import { useOutput } from './OutputContext'
import { OutputToolbarSlot } from './OutputToolbar'
import { emptyData, isTable, tabs, createDecoder, type View } from './performance'

const categoryIcons: Record<string, string> = {
  World: 'globe',
  Timing: 'timer',
  Memory: 'memory-stick',
  Network: 'network',
  Client: 'monitor'
}
const chartIcons: Record<string, string> = {
  entities: 'box',
  chunks: 'layers',
  server_tick_timings: 'activity',
  commands: 'square-terminal',
  app_memory: 'memory-stick',
  runtime_memory: 'file-code',
  client_frame_timings: 'monitor',
  client_memory: 'memory-stick',
  packets: 'network'
}
function metric(view: View) {
  const [current, publish] = createSignal(emptyData())
  return { ...view, current, publish }
}

// Allocate one bounded history per view for the lifetime of the connection.
function diagnostics(schema: Parameters<typeof tabs>[0]) {
  const groups = new Map<string, ReturnType<typeof metric>[]>()
  for (const [name, views] of tabs(schema)) groups.set(name, views.map(metric))
  return { groups, decode: untrack(() => createDecoder([...groups.values()].flat())) }
}

export function PerformanceOutput(props: { send: PerformanceRequest; sessionId: string | null }) {
  const [source, setSource] = createSignal(diagnostics(null))
  const groups = () => source().groups
  // A rejoining world can connect before its schema arrives.
  const [preferred, select] = createSignal('World')
  const selected = createMemo(() => (groups().has(preferred()) ? preferred() : 'World'))
  const [connection, connect] = createSignal<number | null>(null)
  const [paused, pause] = createSignal(false)
  const [error, setError] = createSignal('')
  const views = createMemo(() => groups().get(selected()) ?? [])
  const missing = (view: ReturnType<typeof metric>) =>
    view.data_source === 'client' &&
    !view.current().rows.length &&
    !view.current().series.columns.length
  const missingClient = () => views().some(missing)
  const waitingForClient = () => views().length > 0 && views().every(missing)
  const collectors = createMemo(() => {
    const states: Record<string, boolean> = Object.create(null)
    const active = !paused()
    for (const group of groups().values())
      for (const view of group) states[view.stat_group_id] = active
    return states
  })
  let closed = false
  const { state, current } = useOutput()
  const debug = () => state().debugger
  /** Minecraft on another device; while a debugger is attached, its game is shown. */
  const remote = () => !props.sessionId && debug().bindHost === '0.0.0.0'
  /** The user asked for client diagnostics, so this says how that went. */
  const [asked, ask] = createSignal<'pending' | 'done' | null>(null)
  async function enable() {
    ask('pending')
    await current()?.debugger.setUpMinecraft()
    if (!closed) ask('done')
  }
  const enabled = () => {
    if (asked() !== 'done' || debug().minecraft.error) return debug().minecraft.error
    switch (debug().minecraft.setup) {
      case 'running':
        return 'Quit Minecraft once. Salp changes the setting as soon as the game is closed.'
      case 'done':
        return 'Turned on. Start Minecraft and open your world.'
      default:
        return 'Salp found no Minecraft settings on this computer. Turn it on in Minecraft.'
    }
  }
  onSettled(() => {
    const send = props.send
    let timer: ReturnType<typeof setTimeout>
    let sessionId = props.sessionId
    const release = () =>
      send({
        type: 'diagnostics',
        sessionId,
        knownConnection: connection(),
        collectors: null,
        remote: remote()
      }).catch(() => undefined)
    async function poll() {
      if (closed) return
      try {
        if (sessionId !== props.sessionId) {
          await release()
          sessionId = props.sessionId
        }
        if (closed) return
        const result = await send({
          type: 'diagnostics',
          sessionId,
          knownConnection: connection(),
          collectors: collectors(),
          remote: remote()
        })
        if (closed || result.type !== 'diagnostics') return
        setError('')
        let available = source()
        if (result.connection !== connection()) {
          available = diagnostics(result.schema)
          setSource(available)
          connect(result.connection)
        }
        if (!paused() && result.frames.length) available.decode(result.frames)
      } catch (e) {
        if (!closed) setError(String(e))
      } finally {
        if (!closed) timer = setTimeout(() => void poll(), connection() ? 250 : 750)
      }
    }
    void poll()
    return () => {
      closed = true
      clearTimeout(timer)
      void release()
    }
  })
  return (
    <div class="flex h-full flex-col bg-[var(--salp-surface-muted)] text-xs text-[var(--salp-text)]">
      <OutputToolbarSlot id="performance">
        <div class="flex items-center gap-2 text-xs text-[var(--salp-text)]">
          <Select
            ariaLabel="Performance category"
            size="xs"
            class="w-32"
            value={selected()}
            options={[...groups().keys()].map(name => ({
              value: name,
              label: name,
              icon: (
                <Icon
                  name={Object.hasOwn(categoryIcons, name) ? categoryIcons[name]! : 'chart-line'}
                  size={14}
                />
              )
            }))}
            onValueChange={name => {
              if (name !== null) select(name)
            }}
          />
          <Show when={connection()}>
            <span class="hidden shrink-0 items-center gap-1.5 @xl/output-header:flex text-[11px] text-[var(--salp-text-muted)]">
              <span
                class={[
                  'size-1.5 rounded-full',
                  paused() ? 'bg-[var(--salp-warning)]' : 'bg-[var(--salp-success)]'
                ]}
              />
              {paused() ? 'Paused' : 'Live'}
            </span>
            <Button
              size="xs"
              variant="outline"
              icon={paused() ? 'play' : 'pause'}
              onClick={() => pause(!paused())}
            >
              {paused() ? 'Resume' : 'Pause'}
            </Button>
          </Show>
        </div>
      </OutputToolbarSlot>
      <div class="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-2">
        <Show when={error()}>
          <p role="alert" class="px-3 py-2 text-[var(--salp-danger)]">
            {error()}
          </p>
        </Show>
        <Show when={connection() !== null && missingClient()}>
          <div
            class={[
              'flex flex-wrap items-center gap-3 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] px-4 py-3',
              waitingForClient() && 'flex-1'
            ]}
          >
            <span class="grid size-9 place-items-center rounded-lg bg-[var(--salp-surface-elevated)] text-[var(--salp-info)]">
              <Icon name="monitor" size={19} />
            </span>
            <div class="min-w-56 flex-1 leading-relaxed">
              <h3 class="mb-1 font-semibold text-[var(--salp-text-highlighted)]">
                Show client performance
              </h3>
              Turn on <strong>Settings → Creator → Enable Client Diagnostics</strong> and reopen
              your world.
              <Show when={!remote() && debug().minecraft.setup === 'otherDebugger'}>
                {' '}
                Salp can do that, and connects Minecraft to itself instead of your other debugger.
              </Show>
              <br />
              <span class="text-[var(--salp-text-muted)]">
                Restart Minecraft to see client memory.
              </span>
            </div>
            <Show when={!remote() && debug().minecraft.setup !== 'unknown'}>
              <Button
                size="xs"
                variant="outline"
                loading={asked() === 'pending'}
                onClick={() => void enable()}
              >
                Turn on
              </Button>
            </Show>
            <Show when={asked() === 'done' && enabled()}>
              {message => (
                <p role="status" class="w-full">
                  {message()}
                </p>
              )}
            </Show>
          </div>
        </Show>
        <Show
          when={connection()}
          fallback={
            <div class="m-auto flex w-full max-w-xl flex-col gap-3 p-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <h3 class="text-sm font-medium text-[var(--salp-text-highlighted)]">
                  Connect a Minecraft world
                </h3>
                <Show when={!props.sessionId}>
                  <MinecraftPlace />
                </Show>
              </div>
              <Show when={!remote() && debug().minecraft.connected} fallback={<MinecraftSteps />}>
                <p role="status">
                  Minecraft is connected. Waiting for its first samples… If none arrive, close other
                  Salp windows, salp dev and any second Minecraft.
                </p>
              </Show>
            </div>
          }
        >
          <Show when={!waitingForClient()}>
            <div class="grid min-h-0 flex-1 auto-rows-[minmax(9rem,1fr)] grid-cols-[repeat(auto-fit,minmax(min(100%,19rem),1fr))] gap-2">
              <For each={views()}>
                {(view, i) => {
                  const current = view.current
                  const icon = Object.hasOwn(chartIcons, view.stat_group_id)
                    ? chartIcons[view.stat_group_id]!
                    : 'chart-line'
                  const title = view.title || view.name
                  return (
                    <section class="flex min-h-36 min-w-0 flex-col overflow-hidden rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] px-3 py-2.5">
                      <Show
                        when={isTable(view)}
                        fallback={
                          <Show
                            when={current().series.columns.length}
                            fallback={
                              <Empty
                                class="m-auto"
                                variant="panel"
                                icon={icon}
                                title={title}
                                description="Waiting for samples…"
                              />
                            }
                          >
                            <TimeSeriesChart
                              title={title}
                              icon={icon}
                              data={current().series}
                              secondsPerSample={0.05}
                              variant={
                                view.display_type === 'stacked_bar_chart'
                                  ? 'stacked-bar'
                                  : view.display_type === 'stacked_line_chart'
                                    ? 'stacked-line'
                                    : 'line'
                              }
                              unit={view.y_label}
                              target={view.target_value}
                              paused={paused()}
                              colorOffset={i()}
                            />
                          </Show>
                        }
                      >
                        <MetricTable
                          title={title}
                          icon={icon}
                          keyLabel={view.key_label}
                          valueLabels={view.value_labels}
                          rows={current().rows}
                          empty="Waiting for samples…"
                        />
                      </Show>
                    </section>
                  )
                }}
              </For>
            </div>
          </Show>
        </Show>
      </div>
    </div>
  )
}
