import { MINECRAFT_LINK_PORT } from '@salpland/protocol'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import type { PerformanceRequest } from './debuggerContracts'
import { Button, Empty, Icon, MetricTable, Select, TimeSeriesChart } from '@salpland/ui'
import { OutputToolbarSlot } from './OutputToolbar'
import { emptyData, isTable, tabs, update, type Data } from './performance'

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
export function PerformanceOutput(props: { send: PerformanceRequest; sessionId: string | null }) {
  const [groups, setGroups] = createSignal(tabs(null))
  // A rejoining world can connect before its schema arrives.
  const [preferred, select] = createSignal('World')
  const category = (available: ReturnType<typeof tabs>) =>
    available.has(preferred()) ? preferred() : 'World'
  const selected = createMemo(() => category(groups()))
  const [connection, connect] = createSignal<number | null>(null)
  const [paused, pause] = createSignal(false)
  const [error, setError] = createSignal('')
  const [setup, message] = createSignal('')
  const [pending, setPending] = createSignal(false)
  const [data, setData] = createSignal<Data[]>([])
  const views = createMemo(() => groups().get(selected()) ?? [])
  const missingClient = () =>
    views().some(
      (v, i) =>
        v.data_source === 'client' && !data()[i]?.rows.length && !data()[i]?.series.columns.length
    )
  const waitingForClient = () =>
    views().length > 0 &&
    views().every(
      (v, i) =>
        v.data_source === 'client' && !data()[i]?.rows.length && !data()[i]?.series.columns.length
    )
  const collectors = createMemo(() => {
    const states: Record<string, boolean> = Object.create(null)
    for (const group of groups().values())
      for (const view of group) states[view.stat_group_id] = false
    if (!paused()) for (const view of views()) states[view.stat_group_id] = true
    return states
  })
  function choose(name: string) {
    if (name === selected()) return
    select(name)
    setData([])
    pause(false)
  }
  let closed = false
  let retry: ReturnType<typeof setTimeout> | undefined
  async function enable() {
    setPending(true)
    try {
      const reply = await props.send({ type: 'enableClientDiagnostics' })
      if (closed || reply.type !== 'clientDiagnostics') return
      if (reply.setup === 'running') {
        message('Quit Minecraft to apply the change. Keep Performance open while you quit.')
        retry = setTimeout(() => void enable(), 2000)
        return
      }
      message(
        reply.setup === 'done'
          ? 'Enabled. Start Minecraft and reopen your world.'
          : 'No local Minecraft settings found. Enable diagnostics in Minecraft.'
      )
    } catch (e) {
      message(String(e))
    }
    setPending(false)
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
        collectors: null
      }).catch(() => undefined)
    async function poll() {
      if (closed) return
      const name = selected()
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
          collectors: collectors()
        })
        if (closed || result.type !== 'diagnostics') return
        setError('')
        if (paused() || name !== selected()) return
        let available = groups()
        const changed = result.connection !== connection()
        if (changed) {
          available = tabs(result.schema)
          setGroups(available)
          connect(result.connection)
        }
        if (changed || result.frames.length)
          setData(
            (available.get(category(available)) ?? []).map((view, i) =>
              update(view, changed ? emptyData() : (data()[i] ?? emptyData()), result.frames)
            )
          )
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
      clearTimeout(retry)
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
              if (name !== null) choose(name)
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
        <Show when={missingClient() || pending()}>
          <div
            class={[
              'flex flex-wrap items-center gap-3 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] px-4 py-3',
              waitingForClient() && connection() !== null && 'flex-1'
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
              <br />
              <span class="text-[var(--salp-text-muted)]">
                Restart Minecraft to see client memory.
              </span>
            </div>
            <Button size="xs" variant="outline" disabled={pending()} onClick={() => void enable()}>
              {pending() ? 'Waiting for Minecraft…' : 'Enable on this computer'}
            </Button>
          </div>
        </Show>
        <Show when={setup()}>
          <p role="status" class="px-3 py-1">
            {setup()}
          </p>
        </Show>
        <Show
          when={connection()}
          fallback={
            <Empty
              variant="panel"
              class="m-auto"
              icon="unplug"
              title="Connect a Minecraft world"
              description={
                <>
                  Open a world with auto-attach enabled or run{' '}
                  <code class="inline-block rounded bg-[var(--salp-surface-elevated)] px-1.5 py-1 text-[var(--salp-text)]">
                    /script debugger connect localhost {MINECRAFT_LINK_PORT}
                  </code>{' '}
                  in chat.
                </>
              }
            />
          }
        >
          <Show when={!waitingForClient()}>
            <div class="grid min-h-0 flex-1 auto-rows-[minmax(9rem,1fr)] grid-cols-[repeat(auto-fit,minmax(min(100%,19rem),1fr))] gap-2">
              <For each={views()}>
                {(view, i) => {
                  const current = () => data()[i()]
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
                            when={current()?.series.columns.length}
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
                              data={current()!.series}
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
                          rows={current()?.rows ?? []}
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
