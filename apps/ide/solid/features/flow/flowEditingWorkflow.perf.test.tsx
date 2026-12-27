import { fireEvent, render, within } from '@solidjs/testing-library'
import { expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createLifetime } from '../../../app/runtime/owner'
import { createDocumentResource } from '../../../app/workbench/resources/documentResource'
import { tick, connectProfiler } from '../../../test/workflowProfile'
import { createFlowNativeModel } from './model/model'
import type { FlowEditorWorkspaceProps } from '../../../app/features/flow/runtime/contracts'
import { FlowEditor } from './FlowEditor'
import { repairFlowLayout } from '@salpland/editor-flow'

const enabled = process.env.SALP_DEEP_FLOW_PROFILE === '1'
function fixture(count: number) {
  return {
    format_version: '1.21.0',
    'minecraft:entity': {
      description: { identifier: 'demo:workflow', is_spawnable: true },
      components: {
        'minecraft:health': { value: 20, max: 40 },
        'minecraft:movement': { value: 0.25 }
      },
      component_groups: Object.fromEntries(
        Array.from({ length: 12 }, (_, index) => [
          `state_${index}`,
          { 'minecraft:variant': { value: index } }
        ])
      ),
      events: Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `demo:event_${index}`,
          {
            sequence: [
              { add: { component_groups: [`state_${index % 12}`] } },
              { trigger: `demo:event_${(index + 1) % count}` }
            ]
          }
        ])
      )
    }
  }
}

it.skipIf(!enabled)(
  'profiles complete Flow source edits, graph/layout publication, rendered UI and Undo/Redo',
  async () => {
    const size = Number(process.env.SALP_DEEP_FLOW_SIZE ?? 400)
    const label = process.env.SALP_DEEP_FLOW_LABEL ?? 'baseline'
    const capture = process.env.SALP_DEEP_FLOW_CAPTURE !== '0'
    const destination = resolve(process.cwd(), '../../target/perf/deep-editing-workflows')
    mkdirSync(destination, { recursive: true })
    const sourceText = JSON.stringify(fixture(size), null, 2)
    const rectangles = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function () {
        return new DOMRect(0, 0, 1200, 800)
      })
    const resourceScope = createLifetime(),
      scope = createLifetime()
    const source = resourceScope.run(() =>
      createDocumentResource({
        identity: 'profile-flow',
        initialSource: sourceText,
        parse: async text => JSON.parse(text)
      })
    )!
    const layout = resourceScope.run(() =>
      createDocumentResource({
        identity: 'profile-flow-layout',
        initialSource: '{"version":2,"layouts":{}}',
        parse: async text => JSON.parse(text)
      })
    )!
    await Promise.all([source.flush(), layout.flush()])
    const props: FlowEditorWorkspaceProps = {
      documentKey: 'profile-flow',
      filePath: 'BP/entities/profile.json',
      viewState: {},
      sourceResource: source,
      layoutResource: layout,
      parseJsonc: JSON.parse,
      get modelValue() {
        return source.read().source
      },
      get layoutValue() {
        return layout.read().source
      }
    }
    const samples: Record<string, number[]> = {
      open: [],
      selection: [],
      edit: [],
      undo: [],
      redo: [],
      relayout: []
    }
    const { profiler, post } = connectProfiler()
    if (capture) {
      await post('Profiler.enable')
      await post('Profiler.setSamplingInterval', { interval: 1000 })
      await post('Profiler.start')
    }
    let view: ReturnType<typeof render> | undefined
    try {
      let start = performance.now()
      const native = scope.run(() => createFlowNativeModel(props, () => true))!
      await tick()
      view = render(() => <FlowEditor model={native.model} />)
      await tick()
      samples.open.push(performance.now() - start)
      const health = 'component:/minecraft:entity/components/minecraft:health'
      const movement = 'component:/minecraft:entity/components/minecraft:movement'
      for (let index = 0; index < 8; index++) {
        const id = index % 2 ? health : movement
        const card = view.container.querySelector<HTMLElement>(`[data-flow-node-id="${id}"]`)!
        expect(card).toBeTruthy()
        start = performance.now()
        fireEvent.click(card)
        await tick()
        samples.selection.push(performance.now() - start)
        expect(native.model.getSnapshot().selectedNodeId).toBe(id)
      }
      for (let index = 0; index < 4; index++) {
        const card = view.container.querySelector<HTMLElement>(`[data-flow-node-id="${health}"]`)!
        const input = within(card).getByRole('textbox', {
          name: 'value',
          exact: true
        }) as HTMLInputElement
        start = performance.now()
        fireEvent.input(input, { target: { value: String(21 + index) } })
        await tick()
        fireEvent.keyDown(input, { key: 'Enter' })
        await native.handle.flush?.()
        await source.flushEdits()
        await tick()
        samples.edit.push(performance.now() - start)
        expect(
          (source.snapshot().parsed as ReturnType<typeof fixture>)['minecraft:entity'].components[
            'minecraft:health'
          ].value
        ).toBe(21 + index)
        expect(
          within(
            view.container.querySelector<HTMLElement>(`[data-flow-node-id="${health}"]`)!
          ).getByRole('textbox', { name: 'value', exact: true })
        ).toHaveProperty('value', String(21 + index))
      }
      const accepted = source.snapshot().source
      for (let index = 0; index < 4; index++) {
        start = performance.now()
        await native.handle.undo?.()
        await tick()
        samples.undo.push(performance.now() - start)
      }
      expect(source.snapshot().source).toBe(sourceText)
      for (let index = 0; index < 4; index++) {
        start = performance.now()
        await native.handle.redo?.()
        await tick()
        samples.redo.push(performance.now() - start)
      }
      expect(source.snapshot().source).toBe(accepted)
      native.model.commands.call('clearSelection')
      await tick()
      for (let index = 0; index < 3; index++) {
        start = performance.now()
        native.model.commands.call('relayout')
        await tick()
        await native.handle.flush?.()
        await tick()
        samples.relayout.push(performance.now() - start)
        expect(source.snapshot().source).toBe(accepted)
      }
      if (capture) {
        const { profile } = await post('Profiler.stop')
        writeFileSync(
          resolve(destination, `flow-${label}-${size}.cpuprofile`),
          JSON.stringify(profile)
        )
      }
      const hash = (value: string) => createHash('sha256').update(value).digest('hex')
      const snapshot = native.model.getSnapshot()
      const stable = (value: unknown): unknown =>
        Array.isArray(value)
          ? value.map(stable)
          : value && typeof value === 'object'
            ? Object.fromEntries(
                Object.keys(value)
                  .sort()
                  .map(key => [key, stable((value as Record<string, unknown>)[key])])
              )
            : value
      writeFileSync(
        resolve(destination, `flow-${label}-${size}.json`),
        JSON.stringify(
          {
            label,
            size,
            capture,
            runtime: {
              cachedBounds: repairFlowLayout.toString().includes('nodeBounds'),
              frozenGraph: Object.isFrozen(snapshot.graph)
            },
            sourceBytes: Buffer.byteLength(sourceText),
            sourceHash: hash(sourceText),
            acceptedHash: hash(accepted),
            graphHash: hash(JSON.stringify(snapshot.graph)),
            layoutHash: hash(layout.snapshot().source),
            geometryHash: hash(
              JSON.stringify(
                stable({
                  nodes: snapshot.renderedNodeViews,
                  edges: snapshot.renderedEdgeViews,
                  groups: snapshot.groupViews
                })
              )
            ),
            history: { undo: source.history.undoSize, redo: source.history.redoSize },
            nodes: snapshot.graph.nodes.length,
            edges: snapshot.graph.edges.length,
            samples
          },
          null,
          2
        )
      )
    } finally {
      profiler.disconnect()
      view?.unmount()
      scope.dispose()
      resourceScope.dispose()
      rectangles.mockRestore()
    }
  },
  120_000
)
