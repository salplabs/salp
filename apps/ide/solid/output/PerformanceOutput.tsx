import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import type { PerformanceRequest } from './debuggerContracts'
import { Button, Empty, Icon, MetricTable, Select, TimeSeriesChart, classes } from '@salpland/ui'
import { MinecraftCard } from './DebuggerConnection'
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

type Diagnostics = Awaited<ReturnType<PerformanceRequest>>
type Frames = Parameters<ReturnType<typeof createDecoder>>[0]

/** Stays mounted once shown, so its history does too. Salp records what it misses meanwhile. */
export function PerformanceOutput(props: {
  send: PerformanceRequest
  sessionId: string | null
  active: boolean
}) {
  const [source, setSource] = createSignal(diagnostics(null))
  const groups = () => source().groups
  // A rejoining world can connect before its schema arrives.
  const [preferred, select] = createSignal('World')
  const selected = createMemo(() => (groups().has(preferred()) ? preferred() : 'World'))
  const [connection, connect] = createSignal<number | null>(null)
  const [paused, pause] = createSignal(false)
  /** The tick someone points at. All charts show it and stand still meanwhile. */
  const [cursor, setCursor] = createSignal<number | null>(null)
  let held: Frames = []
  const inspect = (tick: number | null) => {
    setCursor(tick)
    if (tick !== null || !held.length) return
    untrack(source).decode(held.splice(0))
  }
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
    for (const group of groups().values())
      for (const view of group) states[view.stat_group_id] = true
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
  onSettled(() => () => {
    closed = true
  })
  function show(result: Diagnostics) {
    if (closed) return
    setError('')
    let available = source()
    if (result.connection !== connection()) {
      available = diagnostics(result.schema)
      held = []
      setSource(available)
      connect(result.connection)
      setCursor(null)
    }
    if (!result.frames.length) return
    if (cursor() === null) available.decode(result.frames)
    else held = [...held, ...result.frames].slice(-2400)
  }
  // Pausing stops only this view: resuming shows what happened meanwhile.
  createEffect(
    createMemo(
      () => ({ watching: props.active && !paused(), sessionId: props.sessionId, remote: remote() }),
      {
        equals: (before, next) =>
          before.watching === next.watching &&
          before.sessionId === next.sessionId &&
          before.remote === next.remote
      }
    ),
    ({ watching, sessionId, remote }) => {
      if (!watching) return
      const send = props.send
      let stopped = false
      let timer: ReturnType<typeof setTimeout>
      async function poll() {
        let connected = false
        try {
          const result = await send({
            type: 'diagnostics',
            sessionId,
            knownConnection: untrack(connection),
            collectors: untrack(collectors),
            remote
          })
          connected = result.connection !== null
          show(result)
        } catch (e) {
          if (!stopped) setError(String(e))
        }
        if (!stopped) timer = setTimeout(() => void poll(), connected ? 250 : 750)
      }
      void poll()
      return () => {
        stopped = true
        clearTimeout(timer)
        void send({
          type: 'diagnostics',
          sessionId,
          knownConnection: untrack(connection),
          collectors: null,
          remote
        }).catch(() => undefined)
      }
    }
  )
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
              if (name === null) return
              inspect(null)
              select(name)
            }}
          />
          <Show when={connection()}>
            <span class="hidden shrink-0 items-center gap-1.5 @xl/output-header:flex text-[11px] text-[var(--salp-text-muted)]">
              <span
                class={classes(
                  'size-1.5 rounded-full',
                  paused() ? 'bg-[var(--salp-warning)]' : 'bg-[var(--salp-success)]'
                )}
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
            class={classes(
              'flex flex-wrap items-center gap-3 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] px-4 py-3',
              waitingForClient() && 'flex-1'
            )}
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
            <MinecraftCard
              class="m-auto w-full max-w-xl"
              connected="Waiting for its first samples. If none arrive, close other Salp windows, salp dev and any second Minecraft."
            />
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
                              cursor={cursor()}
                              onCursorChange={inspect}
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
