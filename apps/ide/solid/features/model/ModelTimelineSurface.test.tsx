import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelTimelineSurface } from './ModelTimelineSurface'
import type { TimelineSurfaceTrack } from '../../../app/features/timeline/timelineContracts'

function pointer(target: Element, type: string, values: Record<string, unknown>) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, { button: 0, pointerId: 1, clientX: 0, clientY: 0, ...values })
  fireEvent(target, event)
}

function timelineCallbacks() {
  return {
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
}

function mockRuler(view: ReturnType<typeof render>) {
  const ruler = view.getByRole('slider', { name: 'Animation playhead' })
  vi.spyOn(ruler, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 400, 24))
  return ruler
}

function fixture() {
  const callbacks = timelineCallbacks()
  let update!: (tracks: TimelineSurfaceTrack[]) => void
  const view = render(() => {
    const [tracks, setTracks] = createSignal<TimelineSurfaceTrack[]>([
      {
        id: 'rotation',
        label: 'Rotation',
        markers: [{ id: 'key', time: 0.25, label: 'Root rotation key', shape: 'diamond' }]
      }
    ])
    update = value => {
      setTracks(value)
    }
    return (
      <ModelTimelineSurface
        duration={1}
        currentTime={0}
        tracks={tracks()}
        groups={[]}
        zoom={1}
        ref={() => {}}
        onSeek={callbacks.seek}
        onSelectMarker={callbacks.select}
        onMoveMarker={callbacks.move}
        onAddMarker={callbacks.add}
        onSelectTrack={callbacks.track}
        onToggleGroup={callbacks.group}
        onZoom={callbacks.zoom}
        onScrubStart={callbacks.start}
        onScrubEnd={callbacks.end}
        onKeyDown={() => {}}
      />
    )
  })
  const ruler = mockRuler(view)
  return { callbacks, update, view, ruler }
}
it('retains the exact marker during selection updates and commits pointer retiming once at release', () => {
  const capture = OBSERVE!.diagnostics.capture(),
    f = fixture()
  try {
    const marker = f.view.getByRole('button', { name: 'Root rotation key' })
    Object.assign(marker, {
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      hasPointerCapture: () => true
    })
    pointer(marker, 'pointerdown', { clientX: 200 })
    f.update([
      {
        id: 'rotation',
        label: 'Rotation',
        markers: [{ id: 'key', time: 0.25, label: 'Root rotation key', selected: true }]
      }
    ])
    flush()
    expect(f.view.getByRole('button', { name: 'Root rotation key' })).toBe(marker)
    pointer(marker, 'pointermove', { clientX: 400 })
    expect(f.callbacks.move).not.toHaveBeenCalled()
    pointer(marker, 'pointerup', { clientX: 400 })
    flush()
    expect(f.callbacks.move).toHaveBeenCalledExactlyOnceWith({
      trackId: 'rotation',
      markerId: 'key',
      from: 0.25,
      to: 0.75
    })
    expect(f.callbacks.start).toHaveBeenCalledExactlyOnceWith('key')
    expect(f.callbacks.end).toHaveBeenCalledTimes(1)
    expect(
      capture.events.filter(event => /STRICT_READ|REACTIVE_WRITE|PRIMITIVE_IN/.test(event.code))
    ).toEqual([])
  } finally {
    f.view.unmount()
    capture.stop()
  }
})
it('cancels marker drags and scrubs with the canonical time ruler through pointer and keyboard', () => {
  const f = fixture()
  try {
    const marker = f.view.getByRole('button', { name: 'Root rotation key' })
    pointer(marker, 'pointerdown', { clientX: 200 })
    pointer(marker, 'pointermove', { clientX: 450 })
    pointer(marker, 'pointercancel', {})
    expect(f.callbacks.move).not.toHaveBeenCalled()
    pointer(f.ruler, 'pointerdown', { clientX: 300 })
    pointer(f.ruler, 'pointermove', { clientX: 500 })
    pointer(f.ruler, 'pointerup', { clientX: 500 })
    expect(f.callbacks.seek.mock.calls.map(call => call[0])).toEqual([0.5, 1])
    fireEvent.keyDown(f.ruler, { key: 'ArrowRight' })
    expect(f.callbacks.seek).toHaveBeenLastCalledWith(0.05)
    expect(f.callbacks.end).toHaveBeenCalledTimes(2)
  } finally {
    f.view.unmount()
  }
})

function timelineFixture() {
  const callbacks = timelineCallbacks()
  const initialTracks: TimelineSurfaceTrack[] = [
    {
      id: 'channel:position',
      label: 'Position',
      group: 'channels',
      markers: [{ id: 'cluster', time: 0.5, label: 'Position cluster', previewGroup: 'pose' }]
    },
    {
      id: 'bone:root',
      label: 'Root',
      group: 'bones',
      markers: [{ id: 'bone', time: 0.5, label: 'Root pose', previewGroup: 'bone:root' }]
    }
  ]
  const [tracks, setTracks] = createSignal(initialTracks)
  const [groups, setGroups] = createSignal([
    { id: 'channels', label: 'Channels', expanded: true },
    { id: 'bones', label: 'Bones', expanded: true }
  ])
  const [duration, setDuration] = createSignal(2)
  const [zoom, setZoom] = createSignal(1)
  let handle!: import('./ModelTimelineSurface').ModelTimelineSurfaceHandle
  const view = render(() => (
    <ModelTimelineSurface
      duration={duration()}
      currentTime={0.5}
      tracks={tracks()}
      groups={groups()}
      overviewMarkers={[{ id: 'overview', time: 0.5, label: 'All poses', previewGroup: 'pose' }]}
      insertionLimit={1.5}
      zoom={zoom()}
      ref={value => {
        handle = value
      }}
      onSeek={callbacks.seek}
      onSelectMarker={callbacks.select}
      onMoveMarker={callbacks.move}
      onAddMarker={callbacks.add}
      onSelectTrack={callbacks.track}
      onToggleGroup={callbacks.group}
      onZoom={value => {
        callbacks.zoom(value)
        setZoom(value)
      }}
      onScrubStart={callbacks.start}
      onScrubEnd={callbacks.end}
      onKeyDown={() => {}}
    />
  ))
  const ruler = mockRuler(view)
  return {
    view,
    ruler,
    callbacks,
    initialTracks,
    setTracks,
    setGroups,
    setDuration,
    handle: () => handle
  }
}
it('previews aggregate retiming in the overview without moving the independent bone marker', async () => {
  const f = timelineFixture()
  try {
    const channel = f.view.getByRole('button', { name: 'Position cluster' })
    const overview = f.view.getByRole('button', { name: 'All poses' })
    const bone = f.view.getByRole('button', { name: 'Root pose' })
    pointer(channel, 'pointerdown', { clientX: 200 })
    pointer(channel, 'pointermove', { clientX: 300 })
    // ui-sdk reports a drag's moves at most once a frame.
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
    flush()
    expect(channel.style.left).toBe('50%')
    expect(overview.style.left).toBe('50%')
    expect(bone.style.left).toBe('25%')
    pointer(channel, 'pointerup', { clientX: 300 })
    expect(f.callbacks.move).toHaveBeenCalledExactlyOnceWith({
      trackId: 'channel:position',
      markerId: 'cluster',
      from: 0.5,
      to: 1
    })
  } finally {
    f.view.unmount()
  }
})
it.each(['collapse', 'remove', 'disable', 'retime'])(
  'cancels a timeline gesture when its target changes: %s',
  change => {
    const f = timelineFixture()
    try {
      const key = f.view.getByRole('button', { name: 'Root pose' })
      pointer(key, 'pointerdown', { clientX: 200 })
      pointer(key, 'pointermove', { clientX: 300 })
      flush()
      if (change === 'collapse')
        f.setGroups([
          { id: 'channels', label: 'Channels', expanded: true },
          { id: 'bones', label: 'Bones', expanded: false }
        ])
      else
        f.setTracks(
          f.initialTracks.map(track =>
            track.id !== 'bone:root'
              ? track
              : {
                  ...track,
                  markers:
                    change === 'remove'
                      ? []
                      : track.markers.map(marker => ({
                          ...marker,
                          disabled: change === 'disable',
                          time: change === 'retime' ? 0.75 : marker.time
                        }))
                }
          )
        )
      flush()
      expect(f.callbacks.end).toHaveBeenCalledTimes(1)
      pointer(key, 'pointerup', { clientX: 300 })
      expect(f.callbacks.move).not.toHaveBeenCalled()
      if (change === 'collapse' || change === 'remove')
        expect(f.handle().markerElement('bone')).toBeNull()
    } finally {
      f.view.unmount()
    }
  }
)
it('keeps the overview available for insertion beyond the last key and in zero-duration clips', () => {
  const f = timelineFixture()
  try {
    const overview = f.view.container.querySelector('[data-track-id="overview"]')!
    fireEvent.dblClick(overview, { clientX: 700 })
    expect(f.callbacks.add).toHaveBeenLastCalledWith({ trackId: 'overview', time: 3 })
    f.setDuration(0)
    flush()
    fireEvent.dblClick(overview, { clientX: 500 })
    expect(f.callbacks.add).toHaveBeenLastCalledWith({ trackId: 'overview', time: 0.01 })
  } finally {
    f.view.unmount()
  }
})
it('centers wheel zoom at the cursor time and restores keyboard zoom/reset/navigation', async () => {
  const f = timelineFixture()
  try {
    const root = f.view.getByLabelText('Animation timeline')
    Object.defineProperties(f.ruler, {
      offsetWidth: { configurable: true, value: 800 },
      offsetLeft: { configurable: true, value: 120 }
    })
    Object.defineProperty(root, 'clientWidth', { configurable: true, value: 200 })
    fireEvent.wheel(root, { ctrlKey: true, deltaY: -100, clientX: 200 })
    flush()
    await Promise.resolve()
    expect(f.callbacks.zoom).toHaveBeenLastCalledWith(1.15)
    expect(root.scrollLeft).toBe(220)
    // Plain wheel scrolls tracks natively; only Ctrl/Cmd zooms.
    fireEvent.wheel(root, { deltaY: 35 })
    expect(f.callbacks.zoom).toHaveBeenCalledTimes(1)
    // A pinch on a trackpad is many small steps.
    fireEvent.wheel(root, { ctrlKey: true, deltaY: -0.3, clientX: 200 })
    flush()
    await Promise.resolve()
    expect(f.callbacks.zoom).toHaveBeenLastCalledWith(1.153)
    fireEvent.keyDown(root, { key: '0', ctrlKey: true })
    flush()
    await Promise.resolve()
    expect(root.scrollLeft).toBe(0)
    expect(f.callbacks.zoom).toHaveBeenLastCalledWith(1)
    fireEvent.keyDown(root, { key: '+' })
    expect(f.callbacks.zoom).toHaveBeenLastCalledWith(1.25)
    fireEvent.keyDown(root, { key: 'Home' })
    expect(f.callbacks.seek).toHaveBeenLastCalledWith(0)
    fireEvent.keyDown(root, { key: 'End' })
    expect(f.callbacks.seek).toHaveBeenLastCalledWith(2)
    fireEvent.keyDown(root, { key: 'ArrowRight', shiftKey: true })
    expect(f.callbacks.seek).toHaveBeenLastCalledWith(0.6)
  } finally {
    f.view.unmount()
  }
})
it('ends scrubbing on Escape and ignores later pointer movement', async () => {
  const f = timelineFixture()
  try {
    pointer(f.ruler, 'pointerdown', { clientX: 300 })
    fireEvent.keyDown(f.ruler, { key: 'Escape' })
    pointer(f.ruler, 'pointermove', { clientX: 400 })
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
    pointer(f.ruler, 'pointerup', { clientX: 400 })
    expect(f.callbacks.end).toHaveBeenCalledTimes(1)
    expect(f.callbacks.seek).toHaveBeenCalledTimes(1)
  } finally {
    f.view.unmount()
  }
})
