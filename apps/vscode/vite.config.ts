import { defineConfig } from 'vite-plus'
import { workspaceVersion } from '../../.github/scripts/release.mjs'

/** One CommonJS file: the VSIX ships no node_modules, and VS Code provides `vscode`. */
export default defineConfig({
  define: { __SALP_CLI_VERSION__: JSON.stringify(workspaceVersion()) },
  ssr: { noExternal: true },
  build: {
    // Targets the Node.js runtime of the extension host.
    ssr: true,
    target: 'node20',
    outDir: 'out',
    rolldownOptions: { external: ['vscode'] },
    sourcemap: true,
    // Of the packages in the bundle; shipped beside it.
    license: { fileName: 'licenses.md' },
    lib: { entry: 'src/extension.ts', formats: ['cjs'], fileName: () => 'extension.js' }
  }
})
