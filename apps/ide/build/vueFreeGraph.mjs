/** Packages whose runtime would reintroduce a Vue/Nuxt owner into the IDE. */
const legacyPackage =
  /^(?:vue(?:-router|-demi)?|nuxt|@vue\/[^/]+|@nuxt\/[^/]+|@vueuse\/[^/]+|@unhead\/vue|@tanstack\/vue-virtual|motion-v)(?:\/|$)/

/**
 * Inspect resolved modules, including pnpm's physical package paths and virtual
 * SFC requests. This deliberately checks the loaded graph as well as emitted
 * chunks: an unused Vue import is still an obsolete build dependency.
 *
 * @param {Iterable<string>} moduleIds
 * @returns {string[]}
 */
export function legacyFrontendModules(moduleIds) {
  const forbidden = new Set()
  for (const id of moduleIds) {
    const path = id.replaceAll('\\', '/').replaceAll('\0', '')
    if (/\.vue(?:\?|$)/.test(path) || /(?:^|\/)apps\/ide\/app\/state(?:\/|$)/.test(path)) {
      forbidden.add(id)
      continue
    }
    const packages = path.split('/node_modules/').slice(1)
    if (legacyPackage.test(path) || packages.some(name => legacyPackage.test(name))) {
      forbidden.add(id)
    }
  }
  return [...forbidden].sort()
}

/** Component examples belong to their standalone package entry, including lazy chunks. */
export function developmentFrontendModules(moduleIds) {
  return [...moduleIds]
    .filter(id => {
      const path = id.replaceAll('\\', '/').replaceAll('\0', '')
      return (
        /(?:^|\/)packages\/(?:ui\/gallery|example-ui-extension)(?:\/|$)/.test(path) ||
        /(?:^|\/)apps\/ide\/solid\/(?:ComponentWorkbench\.|workbench\/)/.test(path) ||
        /^@salplabs\/example-ui-extension(?:\/|$)/.test(path)
      )
    })
    .sort()
}

/** @returns {import('vite').Plugin} */
export function vueFreeIdeGraph() {
  return {
    name: 'salp-vue-free-ide-graph',
    apply: 'build',
    generateBundle() {
      const modules = [...this.getModuleIds()]
      const examples = developmentFrontendModules(modules)
      if (examples.length)
        this.error(
          [
            'The IDE production graph contains component gallery or example modules:',
            ...examples.map(id => `  ${id}`)
          ].join('\n')
        )
      const forbidden = legacyFrontendModules(modules)
      if (!forbidden.length) return
      this.error(
        [
          'The IDE production graph contains Vue/Nuxt modules or the removed state engine. Use native Solid owners:',
          ...forbidden.slice(0, 12).map(id => `  ${id}`),
          ...(forbidden.length > 12 ? [`  …and ${forbidden.length - 12} more`] : [])
        ].join('\n')
      )
    }
  }
}
