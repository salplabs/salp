import { render, waitFor } from '@solidjs/testing-library'
import { describe, expect, it, vi } from 'vitest'
import type { DeviceExport, DevicePageState } from '@salplabs/protocol'
import { connectSidecar, sidecarStatus } from './connection'
import { ago, Sidecar } from './Sidecar'

const exported = (build: number, revision = build): DeviceExport => ({
  label: `dev 1.0.${build}`,
  version: `1.0.${build}`,
  files: [{ name: `demo-dev-v1_0_${build}.mcaddon`, bytes: 2048 }],
  revision,
  build,
  at: 1_000
})

const page = (overrides: Partial<DevicePageState>): DevicePageState => ({
  revision: 1,
  now: 1_000,
  project: { name: 'Demo', profile: 'dev', label: 'dev' },
  preparing: false,
  ...overrides
})

const built = (sequence: number, phase: 'building' | 'succeeded' | 'failed' = 'succeeded') => ({
  sequence,
  phase,
  at: 1_000
})

/** A desktop app answering long polls from `states`, one per request; the last one repeats. */
function server(states: DevicePageState[], prepared?: DevicePageState) {
  const requests: string[] = []
  let index = 0
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(`${init?.method ?? 'GET'} ${String(input)}`)
    if (init?.method === 'POST') return Response.json(prepared)
    const state = states[Math.min(index++, states.length - 1)]!
    // Hold the last answer like a long poll that sees no change.
    if (index > states.length) await new Promise(() => {})
    return Response.json(state)
  })
  return { fetch: fetch as unknown as typeof globalThis.fetch, requests }
}

describe('sidecarStatus', () => {
  it('says whether the export holds the latest build', () => {
    expect(sidecarStatus(page({})).kind).toBe('waiting')
    expect(sidecarStatus(page({ export: exported(2), build: built(2) })).kind).toBe('current')
    expect(sidecarStatus(page({ export: exported(2), build: built(3) })).kind).toBe('stale')
    expect(sidecarStatus(page({ export: exported(2), build: built(3, 'building') })).kind).toBe(
      'building'
    )
    expect(sidecarStatus(page({ export: exported(2), build: built(3, 'failed') })).kind).toBe(
      'failed'
    )
    expect(sidecarStatus(page({ export: exported(2), preparing: true })).kind).toBe('preparing')
  })

  it('reads times in words', () => {
    expect(ago(1_000)).toBe('just now')
    expect(ago(12_000)).toBe('12s ago')
    expect(ago(4 * 60_000)).toBe('4 min ago')
  })
})

describe('Sidecar', () => {
  it('shows the project, its label and the current download', async () => {
    const { fetch } = server([page({ export: exported(2), build: built(2) })])
    const view = render(() => <Sidecar connection={connectSidecar({ fetch })} />)
    expect(await view.findByText('Up to date')).toBeTruthy()
    expect(view.getByText('Demo')).toBeTruthy()
    expect(view.getByText('[dev]')).toBeTruthy()
    const link = view.getByText('demo-dev-v1_0_2.mcaddon').closest('a')!
    expect(link.getAttribute('href')).toBe('files/0/demo-dev-v1_0_2.mcaddon')
  })

  it('follows new builds, and downloads the latest once a request packages it', async () => {
    const download = vi.fn()
    const stale = page({ revision: 2, export: exported(2), build: built(3) })
    const { fetch, requests } = server(
      [page({ export: exported(2), build: built(2) }), stale],
      page({ revision: 3, export: exported(2), build: built(3), preparing: true })
    )
    const connection = connectSidecar({ fetch, download })
    const view = render(() => <Sidecar connection={connection} />)
    expect(await view.findByText('Newer changes are ready')).toBeTruthy()
    expect(requests[1]).toBe('GET state?after=1')
    expect(view.getByText('Previous version')).toBeTruthy()

    view.getByRole('button', { name: /Get the latest version/ }).click()
    expect(await view.findByText('Packaging the latest build…')).toBeTruthy()
    expect(requests).toContain('POST prepare')
    expect(download).not.toHaveBeenCalled()
  })

  it('downloads what it asked for when it arrives', async () => {
    const download = vi.fn()
    const { fetch } = server(
      [
        page({ export: exported(2), build: built(3) }),
        page({ revision: 4, export: exported(3, 3), build: built(3) })
      ],
      page({ revision: 3, export: exported(2), build: built(3), preparing: true })
    )
    // Ask before the long poll brings the export.
    const connection = connectSidecar({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method !== 'POST' && String(input).includes('after='))
          await waitFor(() => {
            expect(connection.waiting()).toBe(true)
          })
        return fetch(input, init)
      }) as typeof globalThis.fetch,
      download
    })
    await waitFor(() => expect(connection.state()?.revision).toBe(1))
    await connection.prepare()
    await waitFor(() => expect(download).toHaveBeenCalledWith('files/0/demo-dev-v1_0_3.mcaddon'))
    expect(connection.waiting()).toBe(false)
    connection.dispose()
  })

  /** A desktop app whose long polls answer `answers` in turn, then hang like a lost answer until aborted. */
  function lossy(first: DevicePageState) {
    const answers = [first]
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const next = answers.shift()
      if (next) return Response.json(next)
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      )
    }) as unknown as typeof globalThis.fetch
    return { fetch, answers }
  }

  it('asks again when a long poll never answers', async () => {
    const { fetch, answers } = lossy(page({ export: exported(2), build: built(2) }))
    const connection = connectSidecar({ fetch, timeout: 50 })
    await waitFor(() => expect(connection.state()?.revision).toBe(1))
    // Lost answers mean the app may be gone, until one arrives again.
    await waitFor(() => expect(connection.online()).toBe(false))
    answers.push(page({ revision: 2, export: exported(3), build: built(3) }))
    await waitFor(() => expect(connection.state()?.revision).toBe(2))
    expect(connection.online()).toBe(true)
    connection.dispose()
  })

  it('asks again when the page comes back to the front', async () => {
    const { fetch, answers } = lossy(page({ export: exported(2), build: built(2) }))
    const connection = connectSidecar({ fetch })
    await waitFor(() => expect(connection.state()?.revision).toBe(1))
    answers.push(page({ revision: 2, export: exported(3), build: built(3) }))
    window.dispatchEvent(new Event('pageshow'))
    await waitFor(() => expect(connection.state()?.revision).toBe(2))
    connection.dispose()
  })
})
