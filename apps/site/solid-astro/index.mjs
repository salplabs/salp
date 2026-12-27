/** Astro integration that wires Solid 2 (`@solidjs/vite-plugin`) for islands. */
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import solid from '@solidjs/vite-plugin'
import { crawlFrameworkPkgs } from 'vitefu'
import { getContainerRenderer as getContainerRendererImpl } from './container-renderer.js'

const here = dirname(fileURLToPath(import.meta.url))

function entry(file) {
  return pathToFileURL(join(here, file)).href
}

export function getContainerRenderer() {
  const base = getContainerRendererImpl()
  return {
    ...base,
    clientEntrypoint: entry('client.js'),
    serverEntrypoint: entry('server.js')
  }
}

function configEnvironmentPlugin(solidNoExternal) {
  return {
    name: '@salpland/solid-astro:config-environment',
    configEnvironment(environmentName) {
      if (environmentName === 'client') {
        return {
          optimizeDeps: {
            include: [entry('client.js')],
            exclude: [entry('server.js')]
          }
        }
      }
      return {
        resolve: { noExternal: solidNoExternal },
        optimizeDeps: { exclude: [entry('server.js')] }
      }
    }
  }
}

export default function solidAstro(options = {}) {
  return {
    name: '@salpland/solid-astro',
    hooks: {
      'astro:config:setup': async ({ command, config, addRenderer, updateConfig }) => {
        const solidPackages = await crawlFrameworkPkgs({
          root: fileURLToPath(config.root),
          isBuild: false,
          isFrameworkPkgByJson(pkgJson) {
            return !!pkgJson.peerDependencies?.['solid-js']
          }
        })
        addRenderer(getContainerRenderer())
        updateConfig({
          vite: {
            plugins: [
              solid({
                include: options.include,
                exclude: options.exclude
              }),
              configEnvironmentPlugin([
                ...solidPackages.ssr.noExternal,
                '@salpland/ui',
                '@ui-sdk/solid',
                '@ui-sdk/core'
              ])
            ],
            resolve: {
              // Solid packages ship JSX under the `solid` export condition. Solid's
              // development runtime (warnings, dev hooks) stays out of production builds.
              conditions: ['solid', 'browser', ...(command === 'dev' ? ['development'] : []), 'import', 'module', 'default'],
              dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals', '@ui-sdk/solid', '@ui-sdk/core']
            },
            optimizeDeps: {
              include: ['solid-js', '@solidjs/web', '@solidjs/signals'],
              exclude: ['@salpland/ui', '@ui-sdk/solid', '@ui-sdk/core']
            },
            ssr: {
              noExternal: ['@salpland/ui', '@ui-sdk/solid', '@ui-sdk/core', 'solid-js', '@solidjs/web', '@solidjs/signals', 'motion']
            }
          }
        })
      }
    }
  }
}
