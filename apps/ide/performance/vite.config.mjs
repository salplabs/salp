import { fileURLToPath } from 'node:url'
import base from '../vite.config.ts'

export default environment => {
  const config = base(environment)
  config.plugins = config.plugins.filter(plugin => plugin?.name !== 'salp-app-entry')
  config.build = {
    ...config.build,
    outDir: '/private/tmp/salp-frontend-performance',
    emptyOutDir: true,
    rollupOptions: { input: fileURLToPath(new URL('./index.html', import.meta.url)) }
  }
  return config
}
