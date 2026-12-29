import { deviceLiterals } from '../pyrosome/deviceLiterals.mjs'
import { defineConfig } from 'vite-plus'
import { resolve } from 'path'

export default defineConfig({
  plugins: [deviceLiterals],
  resolve: {},
  build: {
    lib: {
      entry: {
        index: resolve(__dirname, 'lib/main.ts'),
        core: resolve(__dirname, 'lib/core/index.ts'),
        scene: resolve(__dirname, 'lib/scene/index.ts'),
        orbit: resolve(__dirname, 'lib/viewportOrbit.ts'),
        editor: resolve(__dirname, 'lib/editor/index.ts')
      },
      formats: ['es']
    }
  }
})
