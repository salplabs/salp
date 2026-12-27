/** Bundle the agent host into one portable script for Tauri to ship; the user's Node.js runs it. */
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stageAgentNotices } from './notices.mjs'

const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const root = resolve(packageRoot, '../..')
const require = createRequire(join(packageRoot, 'package.json'))
const output = join(root, 'target/agent-host')
await mkdir(output, { recursive: true })

const hostBuild = await build({
  metafile: true,
  entryPoints: [join(packageRoot, 'src/stdio.ts')],
  outfile: join(output, 'host.mjs'),
  // Keep in step with MIN_NODE_MAJOR in apps/desktop/src-tauri/src/agent_node.rs.
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: {
    js: "import { createRequire as __salpRequire } from 'node:module'; const require = __salpRequire(import.meta.url);"
  },
  // Claude Code and Codex are the user's own installs, found on PATH; the SDK's optional
  // per-platform executables are never bundled.
  external: ['@anthropic-ai/claude-agent-sdk-*']
})
const claudeSdk = dirname(require.resolve('@anthropic-ai/claude-agent-sdk'))
await cp(join(claudeSdk, 'LICENSE.md'), join(output, 'CLAUDE-LICENSE.md'))
await writeFile(
  join(output, 'NOTICE.txt'),
  'Salp agent host: MIT License\nClaude Agent SDK: see CLAUDE-LICENSE.md\n'
)
await stageAgentNotices({
  root,
  output,
  modules: Object.keys(hostBuild.metafile.inputs).map(file => resolve(root, file))
})
console.log('Packaged the agent host and notice inventory')
