import { BoneColumns } from '../src/animations/renderControllers'
import { expect, test } from 'vite-plus/test'
import { EntityRuntime } from '../src/animations/entityRuntime'

// Shared and independent clips exercise both accumulation and first touch.
const ids = Array.from({ length: 16 }, (_, i) => 'controller.animation.' + i)
const definition = {
  description: { scripts: { animate: ids } },
  controllers: Object.fromEntries(
    ids.map((id, i) => [id, { states: { default: { animations: ['idle', 'walk' + i] } } }])
  )
}
for (const record of [true, false]) {
  test(
    'controller playback ' + (record ? 'with debugger' : 'without debugger'),
    async ({ bench }) => {
      const runtime = new EntityRuntime(definition, {}, undefined, record)
      const step = 1 / 120
      for (let i = 0; i < 600; i++) runtime.tick(step)
      expect(runtime.current[0]?.weight).toBe(16)
      expect(runtime.trace.length).toBe(record ? 600 : 0)
      await bench('16 controllers, history ' + (record ? 'on' : 'off'), () => {
        runtime.tick(step)
      }).run()
    }
  )
}

test('render controller bone projection', async ({ bench }) => {
  const runtime = new EntityRuntime(
    {
      description: {
        materials: { default: 'body', glass: 'eye' },
        render_controllers: ['controller.render.test']
      },
      controllers: {},
      renderControllers: {
        'controller.render.test': {
          materials: [{ '*': 'Material.default' }, { 'eye*': 'Material.glass' }],
          part_visibility: [{ 'eye*': 'query.is_baby' }]
        }
      }
    },
    { is_baby: 0 }
  )
  runtime.tick(0)
  const bones = Array.from({ length: 2048 }, (_, i) => (i % 8 ? 'bone' : 'eye') + i)
  const columns = new BoneColumns(bones)
  const expected = runtime.render(bones)
  runtime.draw(columns)
  expect(columns.materials).toEqual([...expected.boneMaterials.values()])
  expect(bones.filter((_, i) => !columns.shown[i])).toEqual(expected.hiddenBones)
  await bench('2048 bones, owned snapshot', () => {
    runtime.render(bones)
  }).run()
  await bench('2048 bones, viewport', () => {
    runtime.draw(columns)
  }).run()
})
