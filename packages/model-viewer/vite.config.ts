import { defineConfig } from 'vite-plus'
import { resolve } from 'path'

export default defineConfig({
  resolve: {},
  build: {
    lib: {
      entry: {
        index: resolve(__dirname, 'lib/main.ts'),
        core: resolve(__dirname, 'lib/core/index.ts'),
        three: resolve(__dirname, 'lib/three/index.ts'),
        orbit: resolve(__dirname, 'lib/viewportOrbit.ts'),
        editor: resolve(__dirname, 'lib/editor/index.ts')
      },
      formats: ['es']
    },
    rollupOptions: {
      external: ['three']
    }
  }
})
