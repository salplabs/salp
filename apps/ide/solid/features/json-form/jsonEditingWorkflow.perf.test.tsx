import { fireEvent, render } from '@solidjs/testing-library'
import { createEffect } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import { createLifetime } from '../../../app/runtime/owner'
import { createDocumentResource } from '../../../app/workbench/resources/documentResource'
import { tick, connectProfiler } from '../../../test/workflowProfile'
import { createJsonVisualModel } from './createJsonVisualModel'
import { JsonVisualEditor } from './JsonVisualEditor'

const enabled = process.env.SALP_DEEP_EDIT_PROFILE === '1'
function fixture(count: number) {
  return {
    format_version: '1.21.0',
    groups: Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `entity_${index}`,
        {
          identifier: `demo:entity_${index}`,
          health: 20,
          enabled: true,
          speed: 0.25,
          metadata: {
            description: `Authored entity ${index} with editable settings`,
            tags: ['demo:living', 'demo:custom'],
            scale: [1, 1, 1]
          }
        }
      ])
    )
  }
}

it.skipIf(!enabled)(
  'profiles complete canonical JSON form selection/edit/undo through visible UI settlement',
  async () => {
    const size = Number(process.env.SALP_DEEP_EDIT_SIZE ?? 4000)
    const label = process.env.SALP_DEEP_EDIT_LABEL ?? 'baseline'
    const capture = process.env.SALP_DEEP_EDIT_CAPTURE !== '0'
    const destination = resolve(process.cwd(), '../../target/perf/deep-editing-workflows')
    mkdirSync(destination, { recursive: true })
    const source = JSON.stringify(fixture(size), null, 2)
    const rectangles = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function () {
        return new DOMRect(0, 0, 1200, this.hasAttribute('data-pointer') ? 40 : 800)
      })
    const scope = createLifetime()
    const resource = scope.run(() =>
      createDocumentResource({
        identity: 'profile-json',
        initialSource: source,
        parse: async text => JSON.parse(text)
      })
    )!
    await resource.flush()
    const read = () => {
      const state = resource.read()
      return {
        source: state.source,
        value: state.parsed,
        syntaxError: state.sourceError,
        readOnly: false
      }
    }
    const samples: Record<string, number[]> = {
      open: [],
      selection: [],
      edit: [],
      undo: [],
      redo: []
    }
    const openStart = performance.now()
    const native = scope.run(() =>
      createJsonVisualModel({
        documentKey: 'profile-json',
        filePath: 'BP/entities/profile.json',
        initial: read(),
        viewState: { jsonForm: { focus: '/groups/entity_0' } },
        current: () => true,
        transform: (update, options) => resource.transform(update, options),
        persist() {},
        openSource() {},
        codeOptions: language => ({ modelValue: '', language })
      })
    )!
    scope.run(() => createEffect(read, snapshot => native.update(snapshot)))
    const view = render(() => <JsonVisualEditor model={native.model} />)
    await tick()
    samples.open.push(performance.now() - openStart)
    const { profiler, post } = connectProfiler()
    if (capture) {
      await post('Profiler.enable')
      await post('Profiler.setSamplingInterval', { interval: 1000 })
      await post('Profiler.start')
    }
    try {
      for (let index = 0; index < 24; index++) {
        const pointer = index % 2 ? '/groups/entity_0/health' : '/groups/entity_0/speed'
        const row = view.container.querySelector<HTMLElement>(`[data-pointer="${pointer}"]`)!
        expect(row).toBeTruthy()
        const start = performance.now()
        fireEvent.click(row)
        await tick()
        samples.selection.push(performance.now() - start)
        expect(row.getAttribute('aria-selected')).toBe('true')
      }
      for (let index = 0; index < 5; index++) {
        const input = view.getByRole('textbox', { name: 'Health' }) as HTMLInputElement
        const start = performance.now()
        fireEvent.input(input, { target: { value: String(21 + index) } })
        fireEvent.keyDown(input, { key: 'Enter' })
        await resource.flushEdits()
        await tick()
        samples.edit.push(performance.now() - start)
        expect(
          (resource.snapshot().parsed as ReturnType<typeof fixture>).groups.entity_0!.health
        ).toBe(21 + index)
        expect((view.getByRole('textbox', { name: 'Health' }) as HTMLInputElement).value).toBe(
          String(21 + index)
        )
      }
      const acceptedSource = resource.snapshot().source
      for (let index = 0; index < 5; index++) {
        const start = performance.now()
        expect(await resource.undo()).toBe(true)
        await tick()
        samples.undo.push(performance.now() - start)
      }
      expect(resource.snapshot().source).toBe(source)
      expect(resource.history.canUndo).toBe(false)
      for (let index = 0; index < 5; index++) {
        const start = performance.now()
        expect(await resource.redo()).toBe(true)
        await tick()
        samples.redo.push(performance.now() - start)
      }
      expect(resource.snapshot().source).toBe(acceptedSource)
      if (capture) {
        const { profile } = await post('Profiler.stop')
        writeFileSync(
          resolve(destination, `json-${label}-${size}.cpuprofile`),
          JSON.stringify(profile)
        )
      }
      writeFileSync(
        resolve(destination, `json-${label}-${size}.json`),
        JSON.stringify(
          {
            label,
            size,
            capture,
            runtime: {
              cachedProjection: native.model.getSnapshot.toString().includes('projectSnapshot'),
              frozenDocument: Object.isFrozen(native.model.getSnapshot().value)
            },
            sourceBytes: Buffer.byteLength(source),
            sourceHash: createHash('sha256').update(source).digest('hex'),
            acceptedHash: createHash('sha256').update(acceptedSource).digest('hex'),
            history: { undo: resource.history.undoSize, redo: resource.history.redoSize },
            samples
          },
          null,
          2
        )
      )
      console.info(
        '[editing-workflow]',
        JSON.stringify({
          label,
          size,
          sourceBytes: Buffer.byteLength(source),
          medians: Object.fromEntries(
            Object.entries(samples).map(([key, values]) => [
              key,
              values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]
            ])
          )
        })
      )
    } finally {
      profiler.disconnect()
      view.unmount()
      native.dispose()
      scope.dispose()
      resource.dispose()
      rectangles.mockRestore()
    }
  },
  120_000
)
