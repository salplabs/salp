import { expect, test } from 'vite-plus/test'
import { EntityRuntime } from '../lib/Animations/entityRuntime'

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
