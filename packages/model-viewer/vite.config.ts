import { deviceLiterals } from '../pyrosome/deviceLiterals.mjs'
import { defineConfig } from 'vite-plus'
import { resolve } from 'path'

export default defineConfig({
  plugins: [deviceLiterals],
  resolve: {},
  build: {
    lib: {
      entry: {
        index: resolve(__dirname, 'src/main.ts'),
        core: resolve(__dirname, 'src/core/index.ts'),
        scene: resolve(__dirname, 'src/scene/index.ts'),
        orbit: resolve(__dirname, 'src/viewportOrbit.ts'),
        editor: resolve(__dirname, 'src/editor/index.ts')
      },
      formats: ['es']
    }
  }
})
