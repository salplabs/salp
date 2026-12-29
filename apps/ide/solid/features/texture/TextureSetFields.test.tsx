import { render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TextureCommands, TextureMaterialSnapshot } from './contracts'
import { commitFormValue } from '../../../test/jsonForm'
import { TextureSetFields } from './TextureSetFields'

const cleanups: Array<() => void> = []
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach(cleanup => cleanup())
)

const settled = () => new Promise(resolve => setTimeout(resolve, 0))

function mount(update: (name: string, value: unknown) => Promise<boolean> = async () => true) {
  const set = { color: 'stone', normal: 'stone_normal', metalness_emissive_roughness: [0.5, 0, 1] }
  const material = {
    sourcePath: 'RP/textures/blocks/stone.png',
    documentPath: 'RP/textures/blocks/stone.texture_set.json',
    documentSource: JSON.stringify({ format_version: '1.21.30', 'minecraft:texture_set': set }),
    documentValue: { format_version: '1.21.30', 'minecraft:texture_set': set },
    document: {
      formatVersion: '1.21.30',
      diagnostics: [],
      layers: {
        color: { kind: 'reference', value: 'stone' },
        normal: { kind: 'reference', value: 'stone_normal' },
        metalness_emissive_roughness: { kind: 'uniform', value: [0.5, 0, 1] }
      }
    },
    sourceError: null,
    activeLayer: 'color',
    layers: ['color', 'normal'],
    images: {},
    animation: null,
    revision: 0,
    sourceRevision: 1
  } as unknown as TextureMaterialSnapshot
  const updateLayer = vi.fn(update)
  const commands = { updateLayer, languageService: () => null } as unknown as TextureCommands
  const errors: Array<string | null> = [],
    saving: Array<string | null> = []
  const [current, setCurrent] = createSignal(material),
    [readOnly, setReadOnly] = createSignal(false)
  const view = render(() => (
    <TextureSetFields
      material={current()}
      readOnly={readOnly()}
      commands={commands}
      onError={message => errors.push(message)}
      onSaving={name => saving.push(name)}
    />
  ))
  cleanups.push(view.unmount)
  flush()
  return {
    view,
    updateLayer,
    errors,
    saving,
    setReadOnly,
    replace: (patch: Partial<TextureMaterialSnapshot>) => {
      setCurrent({ ...current(), ...patch })
      flush()
    }
  }
}

describe('texture-set fields through the shared JSON form', () => {
  it('updates a reference through the canonical layer command and trims it', async () => {
    const f = mount()
    commitFormValue(f.view.container, 'Color', '  granite  ')
    await settled()
    expect(f.updateLayer).toHaveBeenCalledWith('color', 'granite')
  })

  it('keeps a uniform array as numbers when one channel changes', async () => {
    const f = mount()
    commitFormValue(f.view.container, '2', '0.25')
    await settled()
    expect(f.updateLayer).toHaveBeenCalledWith('metalness_emissive_roughness', [0.5, 0.25, 1])
  })

  it('rejects an empty reference without writing', async () => {
    const f = mount()
    commitFormValue(f.view.container, 'Color', '   ')
    await settled()
    expect(f.updateLayer).not.toHaveBeenCalled()
    expect(f.errors.at(-1)).toBe('A linked map reference cannot be empty.')
  })

  it('reports a failed update', async () => {
    const f = mount(async () => false)
    commitFormValue(f.view.container, 'Normal', 'other_normal')
    await settled()
    expect(f.errors.at(-1)).toBe('The texture-set field could not be updated.')
  })
  it.each(['document', 'revision', 'source'] as const)(
    'retires a late failed update after the %s changes',
    async change => {
      let finish!: (value: boolean) => void
      const pending = new Promise<boolean>(resolve => {
        finish = resolve
      })
      const f = mount(() => pending)
      commitFormValue(f.view.container, 'Color', 'granite')
      expect(f.saving.at(-1)).toBe('color')
      f.replace(
        change === 'document'
          ? { documentPath: 'RP/textures/blocks/new.texture_set.json' }
          : change === 'revision'
            ? { sourceRevision: 2 }
            : { documentSource: '{"changed":true}' }
      )
      await settled()
      flush()
      expect(f.saving.at(-1)).toBeNull()
      finish(false)
      await settled()
      expect(f.errors.filter(Boolean)).toEqual([])
    }
  )

  it('saves one map after the other, and keeps what waits when the file arrives', async () => {
    const answers: ((value: boolean) => void)[] = []
    const f = mount(() => new Promise(resolve => answers.push(resolve)))
    commitFormValue(f.view.container, 'Color', 'granite')
    commitFormValue(f.view.container, 'Normal', 'granite_normal')
    await settled()
    expect(f.updateLayer.mock.calls).toEqual([['color', 'granite']])
    const set = {
      color: 'granite',
      normal: 'stone_normal',
      metalness_emissive_roughness: [0.5, 0, 1]
    }
    f.replace({
      sourceRevision: 2,
      documentSource: JSON.stringify({ 'minecraft:texture_set': set }),
      document: {
        layers: {
          color: { kind: 'reference', value: 'granite' },
          normal: { kind: 'reference', value: 'stone_normal' },
          metalness_emissive_roughness: { kind: 'uniform', value: [0.5, 0, 1] }
        }
      } as never
    })
    answers[0]!(true)
    await settled()
    expect(f.updateLayer.mock.calls.at(-1)).toEqual(['normal', 'granite_normal'])
    answers[1]!(false)
    await settled()
    expect(f.updateLayer).toHaveBeenCalledTimes(2)
    expect(f.errors.at(-1)).toBe('The texture-set field could not be updated.')
  })

  it('does not publish a failed completion after disposal', async () => {
    let reject!: (cause: Error) => void
    const f = mount(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail
        })
    )
    commitFormValue(f.view.container, 'Color', 'granite')
    f.view.unmount()
    const errors = [...f.errors],
      saving = [...f.saving]
    reject(new Error('retired storage failure'))
    await settled()
    expect(f.errors).toEqual(errors)
    expect(f.saving).toEqual(saving)
  })

  it('keeps a newly read-only form from dispatching updates', async () => {
    const f = mount()
    f.setReadOnly(true)
    flush()
    commitFormValue(f.view.container, 'Color', 'granite')
    await settled()
    expect(f.updateLayer).not.toHaveBeenCalled()
  })
})
