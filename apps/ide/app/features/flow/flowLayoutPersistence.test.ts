import { afterEach, describe, expect, it } from 'vitest'
import {
  createDocumentResource,
  type DocumentResource
} from '~/workbench/resources/editorResources'
import { commitFlowLayout, revertFlowLayout } from './flowLayoutPersistence'
import {
  defaultFlowLayout,
  parseFlowLayoutDocument,
  serializeFlowLayoutDocument,
  type FlowLayout
} from '@salpland/editor-flow'

const resources: DocumentResource<unknown>[] = []
afterEach(() => resources.splice(0).forEach(resource => resource.dispose()))

function createSidecar(source = serializeFlowLayoutDocument({}), savedSource = source) {
  const resource = createDocumentResource<unknown>({
    identity: 'flow-layout-persistence-test',
    initialSource: source,
    parse: async value => JSON.parse(value),
    revert: async () => savedSource
  })
  resources.push(resource)
  return resource
}

function layoutWithDraft(id: string): FlowLayout {
  return {
    ...defaultFlowLayout(),
    nodes: { [`response:draft:${id}`]: { x: 100, y: 200 } },
    collapsedNodes: { [`response:draft:${id}`]: true },
    draftNodes: [
      { id, name: 'queue_command', label: 'Queue command', value: { command: [`say ${id}`] } }
    ]
  }
}

describe('Flow sidecar persistence', () => {
  it('preserves both layouts and detached drafts when separate panes commit concurrently', async () => {
    const resource = createSidecar()
    const first = layoutWithDraft('first')
    const second = layoutWithDraft('second')

    expect(
      await Promise.all([
        commitFlowLayout(resource, 'bp/entities/first.json', first),
        commitFlowLayout(resource, 'bp/entities/second.json', second)
      ])
    ).toEqual([true, true])

    const saved = parseFlowLayoutDocument(resource.source.value).layouts
    expect(saved['bp/entities/first.json']).toEqual(first)
    expect(saved['bp/entities/second.json']).toEqual(second)
    expect(resource.dirty.value).toBe(true)
  })

  it('leaves a malformed sidecar unchanged unless recovery is explicitly allowed', async () => {
    const malformed = '{ malformed'
    const resource = createSidecar(malformed)

    await expect(
      commitFlowLayout(resource, 'bp/entities/demo.json', layoutWithDraft('demo'))
    ).rejects.toThrow()

    expect(resource.source.value).toBe(malformed)
    expect(resource.dirty.value).toBe(false)
  })

  it('allows a later explicit recovery after a rejected commit without poisoning the queue', async () => {
    const resource = createSidecar('{ malformed')
    const layout = layoutWithDraft('recovered')
    const rejected = commitFlowLayout(resource, 'bp/entities/demo.json', layout)
    const recovery = commitFlowLayout(resource, 'bp/entities/demo.json', layout, {
      allowRecovery: true
    })

    await expect(rejected).rejects.toThrow()
    await expect(recovery).resolves.toBe(true)

    expect(parseFlowLayoutDocument(resource.source.value).layouts['bp/entities/demo.json']).toEqual(
      layout
    )
    expect(resource.dirty.value).toBe(true)
  })

  it('creates a dirty sidecar for the first save when the optional file is empty', async () => {
    const resource = createSidecar('')
    const layout = layoutWithDraft('new')

    await expect(commitFlowLayout(resource, 'bp/entities/new.json', layout)).resolves.toBe(true)

    expect(parseFlowLayoutDocument(resource.source.value).layouts['bp/entities/new.json']).toEqual(
      layout
    )
    expect(resource.dirty.value).toBe(true)
    expect(resource.history.canUndo).toBe(true)
  })

  it("reverts one layout while retaining another pane's queued unsaved drafts", async () => {
    const savedFirst = layoutWithDraft('saved-first')
    const savedSecond = layoutWithDraft('saved-second')
    const resource = createSidecar(
      serializeFlowLayoutDocument({ first: savedFirst, second: savedSecond })
    )
    await commitFlowLayout(resource, 'first', layoutWithDraft('changed-first'))
    const changedSecond = layoutWithDraft('changed-second')

    expect(
      await Promise.all([
        commitFlowLayout(resource, 'second', changedSecond),
        revertFlowLayout(resource, 'first')
      ])
    ).toEqual([true, true])

    expect(parseFlowLayoutDocument(resource.source.value).layouts).toEqual({
      first: savedFirst,
      second: changedSecond
    })
    expect(resource.dirty.value).toBe(true)
  })

  it('leaves the sidecar clean when reverting its only changed layout', async () => {
    const saved = serializeFlowLayoutDocument({
      first: layoutWithDraft('saved-first'),
      second: layoutWithDraft('saved-second')
    })
    const resource = createSidecar(saved)
    await commitFlowLayout(resource, 'first', layoutWithDraft('changed-first'))

    await expect(revertFlowLayout(resource, 'first')).resolves.toBe(true)

    expect(resource.source.value).toBe(saved)
    expect(resource.dirty.value).toBe(false)
    expect(resource.history.canUndo).toBe(false)
  })

  it('removes a reverted layout absent from the saved sidecar while retaining other work', async () => {
    const resource = createSidecar()
    const retained = layoutWithDraft('retained')
    await commitFlowLayout(resource, 'new', layoutWithDraft('new'))
    await commitFlowLayout(resource, 'other', retained)

    await expect(revertFlowLayout(resource, 'new')).resolves.toBe(true)

    expect(parseFlowLayoutDocument(resource.source.value).layouts).toEqual({ other: retained })
    expect(resource.dirty.value).toBe(true)
  })

  it('returns false and restores current work when the saved sidecar is malformed', async () => {
    const resource = createSidecar(
      serializeFlowLayoutDocument({ other: layoutWithDraft('retained') }),
      '{ malformed'
    )
    const current = resource.source.value

    await expect(revertFlowLayout(resource, 'first')).resolves.toBe(false)

    expect(resource.source.value).toBe(current)
  })
})
