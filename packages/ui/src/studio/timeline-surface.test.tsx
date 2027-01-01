import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { TimelineSurface, type TimelineSurfaceHandle } from './timeline-surface'
import { PlaybackStateBadge, playbackState, TransportControls } from './transport-controls'
import { snapTimelineTime, sparklinePoints, timelineToneColor } from './timeline-model'

function pointer(target: Element, type: string, values: Record<string, unknown>) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, { button: 0, pointerId: 1, clientX: 0, clientY: 0, ...values })
  fireEvent(target, event)
}
function fixture(duration = 2, snapStep = 0.25) {
  let handle!: TimelineSurfaceHandle
  const [id, setId] = createSignal('key')
  const callbacks = {
    seek: vi.fn(),
    select: vi.fn(),
    move: vi.fn(),
    add: vi.fn(),
    track: vi.fn(),
    group: vi.fn(),
    zoom: vi.fn(),
    start: vi.fn(),
    end: vi.fn()
  }
  const view = render(() => (
    <TimelineSurface
      duration={duration}
      ref={value => {
        handle = value
      }}
      currentTime={0.5}
      zoom={1}
      snapStep={snapStep}
      groups={[
        { id: 'bones', label: 'Bones', expanded: true },
        { id: 'events', label: 'Events', expanded: false, count: 3 }
      ]}
      tracks={[
        { id: 'loose', label: 'Loose', markers: [] },
        {
          id: 'bone:root',
          label: 'root',
          group: 'bones',
          icon: 'bone',
          selectable: true,
          selected: true,
          markers: [{ id: id(), time: 0.5, label: 'Root key', color: 'warning' }]
        },
        {
          id: 'event:sound',
          label: 'Sounds',
          group: 'events',
          markers: [{ id: 'sound', time: 1, kind: 'event', label: 'Sound' }]
        }
      ]}
      onSeek={callbacks.seek}
      onSelectMarker={callbacks.select}
      onMoveMarker={callbacks.move}
      onAddMarker={callbacks.add}
      onSelectTrack={callbacks.track}
      onToggleGroup={callbacks.group}
      onZoom={callbacks.zoom}
      onScrubStart={callbacks.start}
      onScrubEnd={callbacks.end}
    />
  ))
  const ruler = view.getByRole('slider', { name: 'Animation playhead' })
  vi.spyOn(ruler, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 400, 24))
  return { view, ruler, callbacks, handle, setId }
}

it('groups markers by track and reports clicks on collapsed events', () => {
  const f = fixture()
  const bones = f.view.getByRole('region', { name: 'Bones' })
  expect(within(bones).getByRole('button', { name: 'Root key' })).toBeTruthy()
  const events = f.view.getByRole('button', { name: /Events/ })
  expect(events.getAttribute('aria-expanded')).toBe('false')
  expect(events.textContent).toContain('3')
  expect(f.view.queryByRole('button', { name: 'Sound' })).toBeNull()
  fireEvent.click(events)
  expect(f.callbacks.group).toHaveBeenCalledWith('events')
  fireEvent.click(f.view.getByRole('button', { name: 'root' }))
  expect(f.callbacks.track).toHaveBeenCalledWith('bone:root')
  expect(f.view.getByRole('button', { name: 'Root key' }).style.background).toBe(
    'var(--salp-warning)'
  )
})

it('snaps retimed markers to the step unless Alt is held, and shows the retime readout', async () => {
  const f = fixture()
  const key = f.view.getByRole('button', { name: 'Root key' })
  pointer(key, 'pointerdown', { clientX: 200 })
  pointer(key, 'pointermove', { clientX: 262 })
  // ui-sdk reports a drag's moves at most once a frame.
  await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
  flush()
  expect(f.view.getByRole('status').textContent).toBe('0.50s → 0.75s')
  pointer(key, 'pointerup', { clientX: 262 })
  expect(f.callbacks.move).toHaveBeenLastCalledWith({
    trackId: 'bone:root',
    markerId: 'key',
    from: 0.5,
    to: 0.75
  })
  pointer(key, 'pointerdown', { clientX: 200 })
  pointer(key, 'pointermove', { clientX: 262, altKey: true })
  pointer(key, 'pointerup', { clientX: 262 })
  expect(f.callbacks.move).toHaveBeenLastCalledWith({
    trackId: 'bone:root',
    markerId: 'key',
    from: 0.5,
    to: 0.81
  })
})

it('scrubs from empty lanes and exposes footer zoom controls', () => {
  const f = fixture()
  const lane = f.view.container.querySelector('[data-track-id="bone:root"]')!
  pointer(lane, 'pointerdown', { clientX: 300 })
  pointer(lane, 'pointerup', { clientX: 300 })
  expect(f.callbacks.seek).toHaveBeenCalledWith(1)
  expect(f.callbacks.end).toHaveBeenCalledOnce()
  expect(
    f.view.getByRole('button', { name: 'Zoom out timeline' }).getAttribute('aria-disabled')
  ).toBe('true')
  fireEvent.click(f.view.getByRole('button', { name: 'Zoom in timeline' }))
  expect(f.callbacks.zoom).toHaveBeenCalledWith(1.25)
})

it('resolves tones and snaps within the clip', () => {
  expect(timelineToneColor('info')).toBe('var(--salp-info)')
  expect(timelineToneColor('#123456')).toBe('#123456')
  expect(snapTimelineTime(0.137, 0.05)).toBe(0.15)
  expect(snapTimelineTime(9, 0.05, 2)).toBe(2)
})

it('names transport commands for the subject and toggles loop playback', () => {
  const play = vi.fn(),
    loop = vi.fn(),
    next = vi.fn()
  render(() => (
    <TransportControls
      playing={false}
      subject="particles"
      onTogglePlay={play}
      onNext={next}
      loop={false}
      onLoopChange={loop}
    />
  ))
  fireEvent.click(screen.getByRole('button', { name: 'Play particles' }))
  fireEvent.click(screen.getByRole('button', { name: 'Next keyframe' }))
  fireEvent.click(screen.getByRole('button', { name: 'Loop playback' }))
  expect(play).toHaveBeenCalledOnce()
  expect(next).toHaveBeenCalledOnce()
  expect(loop).toHaveBeenCalledWith(true)
  expect(screen.queryByRole('button', { name: 'Stop particles' })).toBeNull()
})

it('draws spans and a sparkline behind a track', () => {
  const { container } = render(() => (
    <TimelineSurface
      duration={4}
      currentTime={0}
      zoom={1}
      groups={[]}
      tracks={[
        {
          id: 'emitter',
          label: 'Emitter',
          markers: [],
          spans: [{ id: 'active', start: 0, end: 2, label: 'Active', color: 'primary' }],
          sparkline: [0, 1, 0.5],
          sparklineRange: { start: 1, end: 3 }
        }
      ]}
      onSeek={() => {}}
      onSelectMarker={() => {}}
      onMoveMarker={() => {}}
      onAddMarker={() => {}}
      onSelectTrack={() => {}}
      onToggleGroup={() => {}}
      onZoom={() => {}}
      onScrubStart={() => {}}
      onScrubEnd={() => {}}
    />
  ))
  const span = container.querySelector<HTMLElement>('[data-slot="timeline-span"]')!
  expect(span.style.left).toBe('0%')
  expect(span.style.width).toBe('50%')
  expect(span.textContent).toBe('Active')
  const line = container.querySelector<SVGElement>('[data-slot="timeline-sparkline"]')!
  expect(line.style.left).toBe('25%')
  expect(line.style.width).toBe('50%')
})

it('spreads sparkline samples across the box with 1 at the top', () => {
  expect(sparklinePoints([0, 1, 0.5])).toBe('0,100 50,0 100,50')
  expect(sparklinePoints([])).toBe('')
})

it('names marker navigation and shows the same play state in every studio', () => {
  render(() => (
    <>
      <TransportControls
        subject="particles"
        marker="event"
        playing={false}
        onTogglePlay={() => {}}
        onPrevious={() => {}}
        onNext={() => {}}
      />
      <PlaybackStateBadge state={playbackState(false, true)} />
    </>
  ))
  expect(screen.getByRole('button', { name: 'Previous event' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Next event' })).toBeTruthy()
  expect(screen.getByText('Paused')).toBeTruthy()
  expect(playbackState(true, true)).toBe('Playing')
  expect(playbackState(false, false)).toBe('Stopped')
})

it('releases the old button from marker lookup after retiming', () => {
  const f = fixture()
  const old = f.handle.markerElement('key')!
  expect(old.isConnected).toBe(true)
  f.setId('retimed')
  flush()
  expect(old.isConnected).toBe(false)
  const contains = vi.spyOn(Node.prototype, 'contains')
  try {
    expect(f.handle.markerElement('key')).toBeNull()
    expect(contains).not.toHaveBeenCalledWith(old)
    expect(f.handle.markerElement('retimed')?.isConnected).toBe(true)
  } finally {
    contains.mockRestore()
  }
})

it.each([1.03, 1.03678])('clamps a snapped insertion to the end of a %s second clip', duration => {
  const f = fixture(duration, 0.05)
  const lane = f.view.container.querySelector('[data-track-id="bone:root"]')!
  fireEvent.dblClick(lane, { clientX: 499.6 })
  expect(f.callbacks.add).toHaveBeenCalledWith({ trackId: 'bone:root', time: duration })
})

it('ends a drag once without moving a marker replaced by its track', () => {
  const f = fixture()
  const key = f.handle.markerElement('key')!
  pointer(key, 'pointerdown', { clientX: 200 })
  pointer(key, 'pointermove', { clientX: 325 })
  f.setId('replacement')
  flush()
  expect(f.callbacks.end).toHaveBeenCalledOnce()
  pointer(f.ruler, 'pointerup', { clientX: 325 })
  expect(f.callbacks.move).not.toHaveBeenCalled()
  expect(f.callbacks.end).toHaveBeenCalledOnce()
})
