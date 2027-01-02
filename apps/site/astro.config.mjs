import { deviceLiterals } from '../../packages/pyrosome/deviceLiterals.mjs'
import { comparisonIcons } from '../../packages/actions/page/icons.ts'
import { defineConfig } from 'astro/config'
import mdx from '@astrojs/mdx'
import sitemap from '@astrojs/sitemap'
import { unified } from '@astrojs/markdown-remark'
import icon from 'astro-icon'
import tailwindcss from '@tailwindcss/vite'
import solidAstro from './solid-astro/index.mjs'
import remarkDirective from 'remark-directive'
import { codeTitleRemark, headingPaths, mdcDirectives } from './src/lib/mdc.mjs'
import { shikiColors } from './src/lib/shiki.mjs'
import { siteIcons } from './solid-astro/siteIcons.mjs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  site: 'https://salp.app',
  output: 'static',
  trailingSlash: 'never',
  build: {
    // GitHub Pages answers /docs/x with docs/x.html, but redirects it to /docs/x/ for a folder.
    format: 'file'
  },
  integrations: [
    // No include filter: Astro islands and @salplabs/ui ship raw Solid TSX and must
    // all go through @solidjs/vite-plugin (path aliases break narrow include globs).
    solidAstro(),
    mdx(),
    sitemap(),
    icon({
      include: {
        lucide: ['*'],
        'simple-icons': ['apple', 'github', 'linux', 'visualstudiocode', 'windows']
      }
    })
  ],
  markdown: {
    shikiConfig: shikiColors,
    processor: unified({
      remarkPlugins: [remarkDirective, codeTitleRemark, headingPaths, mdcDirectives]
    })
  },
  vite: {
    define: { __ICONS__: JSON.stringify(comparisonIcons) },
    plugins: [deviceLiterals, tailwindcss(), siteIcons({ root })],
    resolve: {
      dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals']
    },
    server: {
      port: 3001,
      strictPort: true
    }
  },
  server: {
    port: 3001,
    host: true
  },
  redirects: {
    '/docs': '/docs/getting-started/introduction',
    '/docs/getting-started': '/docs/getting-started/introduction',
    '/docs/app': '/docs/app/overview',
    '/docs/app/wizards': '/docs/app/create-feature',
    '/docs/app/extension-api': '/docs/extensions/app-ui',
    '/docs/app/extensions': '/docs/extensions/themes',
    '/docs/cli': '/docs/cli/overview',
    '/docs/configuration': '/docs/configuration/config-json',
    '/docs/configuration/modes-and-targets': '/docs/configuration/profiles-and-targets',
    '/docs/scripting': '/docs/scripting/transformers',
    '/docs/scripting/plugins': '/docs/extensions/build-hooks',
    '/docs/extensions': '/docs/extensions/overview',
    '/docs/checks': '/docs/checks/overview'
  }
})
