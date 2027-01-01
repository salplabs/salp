import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, For, OBSERVE, Show } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { WorkspaceController } from '@salplabs/ide-core/workspace'
import type {
  GitHistoryEntry,
  OpenedProject,
  ProjectSearchMatch
} from '@salplabs/ide-runtime/protocol'
import { captureProjectOperation } from '~/project/projectOperation'
import type { SourceControlHost } from '~/workbench/sourceControl/sourceControlHost'
import { createProjectSearchRead } from '~/workbench/search/createProjectSearchRead'
import { createScmHistory } from '~/workbench/sourceControl/historyRead'
import { captureAttribution } from '../attributionCapture'

function gate<T>() {
  let resolve!: (value: T) => void, reject!: (cause: Error) => void, begin!: () => void
  const started = new Promise<void>(yes => {
    begin = yes
  })
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return {
    resolve,
    reject,
    started,
    run: () => {
      begin()
      return promise
    }
  }
}

function projectOperations() {
  const project = { id: 'attribution-project', fs: {} } as OpenedProject
  const controller = new WorkspaceController(
    {
      resources: () => [],
      getDocument: () => undefined,
      retainDocument: () => {
        throw new Error('Unexpected document retention')
      },
      readText: async () => ''
    },
    project
  )
  const documents = {
    controller,
    getResource: () => undefined,
    readResourceSource: async () => undefined
  }
  return {
    capture: () => captureProjectOperation(() => project, documents),
    dispose: () => controller.close()
  }
}

const interact = (work: () => void) =>
  OBSERVE!.attribution.withInteraction(
    { type: 'click', target: 'native read verification controls' },
    work
  )
const match = (path: string): ProjectSearchMatch => ({
  path,
  line: 1,
  column: 1,
  endColumn: 4,
  preview: 'matched text'
})
const commits = (count: number): GitHistoryEntry[] =>
  Array.from({ length: count }, (_, index) => ({
    hash: `commit-${index}`,
    shortHash: `c${index}`,
    subject: `Commit ${index}`,
    author: 'Dev',
    authorEmail: '',
    date: '2026-10-25T00:00:00Z',
    body: ''
  }))

it('attributes real Search reads without silent holds or effect relays through pending, retry, clear and disposal', async () => {
  const capture = captureAttribution()
  const operations = projectOperations()
  const requests = Array.from({ length: 5 }, () => gate<ProjectSearchMatch[]>())
  let index = 0,
    pending: Promise<void> = Promise.resolve()
  const find = vi.fn(() => requests[index++]!.run())
  const view = render(() => {
    const read = createProjectSearchRead({ capture: operations.capture, find })
    const [query, setQuery] = createSignal('first')
    const [controls, setControls] = createSignal(0)
    return (
      <section>
        <input
          aria-label="Search query"
          value={query()}
          onInput={event => setQuery(event.currentTarget.value)}
        />
        <button
          onClick={() => {
            pending = read.search({ pattern: query() })
          }}
        >
          Search
        </button>
        <button
          onClick={() => {
            read.clear()
            setQuery('')
          }}
        >
          Clear Search
        </button>
        <button onClick={() => setControls(value => value + 1)}>Search control</button>
        <output aria-label="Search control count">{controls()}</output>
        <output aria-label="Search status">{read.state().loading ? 'Searching' : 'Ready'}</output>
        <Show when={read.state().error}>
          <p role="alert">{read.state().error}</p>
        </Show>
        <ul>
          <For each={read.state().matches}>{row => <li>{row.path}</li>}</For>
        </ul>
      </section>
    )
  })
  const click = (name: string) =>
    interact(() => fireEvent.click(view.getByRole('button', { name })))
  try {
    flush()
    expect(find).not.toHaveBeenCalled()
    click('Search')
    await requests[0]!.started
    flush()
    expect(view.getByLabelText('Search status').textContent).toBe('Searching')
    click('Search control')
    flush()
    expect(view.getByLabelText('Search control count').textContent).toBe('1')
    requests[0]!.resolve([match('first.json')])
    await pending
    flush()
    expect(view.getByText('first.json')).toBeTruthy()

    interact(() =>
      fireEvent.input(view.getByLabelText('Search query'), { target: { value: 'second' } })
    )
    flush()
    click('Search')
    await requests[1]!.started
    flush()
    expect(view.getByLabelText('Search status').textContent).toBe('Searching')
    expect(view.getByText('first.json')).toBeTruthy()
    click('Search control')
    flush()
    expect(view.getByLabelText('Search control count').textContent).toBe('2')
    expect(view.getByLabelText('Search query')).toHaveProperty('value', 'second')
    requests[1]!.reject(new Error('Search read failed'))
    await pending
    flush()
    expect(view.getByRole('alert').textContent).toBe('Search read failed')
    expect(view.queryByText('first.json')).toBeNull()

    click('Search')
    await requests[2]!.started
    flush()
    expect(view.queryByRole('alert')).toBeNull()
    expect(view.getByLabelText('Search status').textContent).toBe('Searching')
    requests[2]!.resolve([match('second.json')])
    await pending
    flush()
    expect(view.getByText('second.json')).toBeTruthy()

    click('Search')
    await requests[3]!.started
    click('Clear Search')
    await pending
    flush()
    expect(view.getByLabelText('Search status').textContent).toBe('Ready')
    expect(view.queryAllByRole('listitem')).toEqual([])
    requests[3]!.resolve([match('cleared.json')])
    await Promise.resolve()
    flush()
    expect(view.queryByText('cleared.json')).toBeNull()

    click('Search')
    await requests[4]!.started
    view.unmount()
    operations.dispose()
    await pending
    requests[4]!.reject(new Error('Disposed read failed'))
    await Promise.resolve()
    flush()
    expect(capture.history('interaction').length).toBeGreaterThan(0)
  } finally {
    view.unmount()
    operations.dispose()
    flush()
    capture.stop()
  }
  expect(capture.findings()).toEqual([])
})

it('attributes real SCM history reads while retaining rows and responsive controls through retry and retirement', async () => {
  const capture = captureAttribution()
  const operations = projectOperations()
  const requests = Array.from({ length: 5 }, () => gate<GitHistoryEntry[]>())
  let index = 0,
    pending: Promise<unknown> = Promise.resolve()
  const history = vi.fn((_path?: string, _limit?: number) => requests[index++]!.run())
  const host = {
    git: { history },
    gitStatus: { supported: true },
    captureProjectOperation: operations.capture
  } as unknown as SourceControlHost
  const view = render(() => {
    const read = createScmHistory(host)
    const [controls, setControls] = createSignal(0)
    return (
      <section>
        <button
          onClick={() => {
            pending = read.loadHistory()
          }}
        >
          Refresh history
        </button>
        <button
          disabled={!read.historyHasMore() || read.historyLoading()}
          onClick={() => {
            pending = read.loadMoreHistory()
          }}
        >
          Load more
        </button>
        <button
          onClick={() => {
            read.clear()
          }}
        >
          Clear history
        </button>
        <button onClick={() => setControls(value => value + 1)}>History control</button>
        <output aria-label="History control count">{controls()}</output>
        <output aria-label="History status">
          {read.historyLoading() ? 'Loading history' : 'Ready'}
        </output>
        <Show when={read.historyError()}>
          <p role="alert">{read.historyError()}</p>
          <button
            onClick={() => {
              pending = read.retryHistory()
            }}
          >
            Retry history
          </button>
        </Show>
        <ul>
          <For each={read.history()}>{entry => <li>{entry.subject}</li>}</For>
        </ul>
      </section>
    )
  })
  const click = (name: string) =>
    interact(() => fireEvent.click(view.getByRole('button', { name })))
  try {
    flush()
    expect(history).not.toHaveBeenCalled()
    click('Refresh history')
    await requests[0]!.started
    flush()
    expect(view.getByLabelText('History status').textContent).toBe('Loading history')
    click('History control')
    flush()
    expect(view.getByLabelText('History control count').textContent).toBe('1')
    requests[0]!.resolve(commits(51))
    await pending
    flush()
    expect(view.getAllByRole('listitem')).toHaveLength(50)

    click('Load more')
    await requests[1]!.started
    flush()
    expect(view.getByLabelText('History status').textContent).toBe('Loading history')
    expect(view.getAllByRole('listitem')).toHaveLength(50)
    click('History control')
    flush()
    expect(view.getByLabelText('History control count').textContent).toBe('2')
    requests[1]!.reject(new Error('History read failed'))
    await pending
    flush()
    expect(view.getByRole('alert').textContent).toBe('History read failed')
    expect(view.getAllByRole('listitem')).toHaveLength(50)

    click('Retry history')
    await requests[2]!.started
    flush()
    expect(view.getByLabelText('History status').textContent).toBe('Loading history')
    expect(view.getAllByRole('listitem')).toHaveLength(50)
    requests[2]!.resolve(commits(73))
    await pending
    flush()
    expect(history.mock.calls.map(call => call[1])).toEqual([51, 101, 101])
    expect(view.queryByRole('alert')).toBeNull()
    expect(view.getAllByRole('listitem')).toHaveLength(73)

    click('Refresh history')
    await requests[3]!.started
    click('Clear history')
    await pending
    flush()
    expect(view.getByLabelText('History status').textContent).toBe('Ready')
    expect(view.queryAllByRole('listitem')).toEqual([])
    requests[3]!.resolve(commits(73))
    await Promise.resolve()
    flush()
    expect(view.queryAllByRole('listitem')).toEqual([])

    click('Refresh history')
    await requests[4]!.started
    view.unmount()
    operations.dispose()
    await pending
    requests[4]!.reject(new Error('Disposed history failed'))
    await Promise.resolve()
    flush()
    expect(capture.history('interaction').length).toBeGreaterThan(0)
  } finally {
    view.unmount()
    operations.dispose()
    flush()
    capture.stop()
  }
  expect(capture.findings()).toEqual([])
})
