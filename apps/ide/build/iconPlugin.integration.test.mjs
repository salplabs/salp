import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vite-plus/test'

const root = fileURLToPath(new URL('..', import.meta.url))

/** Nothing here runs an engine, so the test also works before they are built. */
const engines = /^@salplabs\/salp-wasm\//

test('the production Solid pipeline renders shell and floating agent glyphs without missing placeholders', async () => {
  const { build, loadConfigFromFile } = await import('vite')
  const { JSDOM } = await import('jsdom')
  const directory = realpathSync(mkdtempSync(join(root, 'app/.icon-render-')))
  const fixture = join(directory, 'entry.tsx')
  writeFileSync(
    fixture,
    `
    import { render } from '@solidjs/web';
    import { onSettled } from 'solid-js';
    import { ToolbarButton } from '@salplabs/ui';
    import { ShellTitlebar } from ${JSON.stringify(join(root, 'app/shell/ui/ShellTitlebar.tsx'))};
    import { AgentContext } from ${JSON.stringify(join(root, 'app/workbench/agent/ui/AgentContext.tsx'))};
    import { AgentSummonPanel } from ${JSON.stringify(join(root, 'app/workbench/agent/ui/AgentSummonPanel.tsx'))};
    const settings = { provider:'claude', model:'default', effort:'medium', models:[], efforts:[] };
    const agent = { providers:{error:{value:null},signingIn:{value:null},defaults:{value:{}}}, threads:{project:{value:1}},
      files:{activeName:()=>null}, next:{selection:{value:null}} };
    const model = { agent, defaults:()=>settings, threads:()=>[], thread:()=>undefined, providers:()=>[],
      connected:()=>false, draft:()=>'', mentions:()=>[] };
    const shell = { menus:[], recentProjects:[], runtimeKind:'web', platform:'linux', hasProject:false,
      hasEditor:true, project:null, restore:{phase:'idle',project:null}, build:{busy:false,phase:'idle'}, shortcuts:{quickOpen:[],build:[]},
      navigation:{regions:{left:true,right:false}}, output:{open:false},
      commandBar:{open:()=>false,mode:()=>'commands',query:()=>'',scope:()=>'commands',loading:()=>false,error:()=>null,hasProject:()=>false,items:()=>[],fileSource:()=>null,featureTypes:()=>null,fileIcon:()=>({icon:'file'})} };
    const commands = {showLibrary(){},openRecentProject(){},openFolder(){},runMenuItem(){},openMenu(){}};
    window.dispose = render(() => <>
      <ShellTitlebar state={shell} host={{commands}} />
      <ToolbarButton icon={'maximize-2'} label="Maximize output panel" />
      <AgentContext value={model}>
        <AgentSummonPanel threadId={null} text="A response with **formatted text**" activity="Working" onThread={()=>{}} onMinimize={()=>{}} focusRef={()=>{}} />
      </AgentContext>
    </>, document.body);
    onSettled(() => { window.ready = true; });
  `
  )
  symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir')
  let dom
  try {
    const { config } = await loadConfigFromFile(
      { command: 'build', mode: 'production' },
      join(root, 'vite.config.ts')
    )
    const plugins = config.plugins
      .flat(Infinity)
      .filter(
        plugin => plugin && (plugin.name === 'salp-icons' || /^solid(?:$|:)/.test(plugin.name))
      )
    assert.deepEqual(
      plugins.map(plugin => plugin.name).filter(name => !name.includes(':')),
      ['salp-icons', 'solid']
    )
    const result = await build({
      configFile: false,
      root,
      logLevel: 'silent',
      plugins,
      resolve: {
        conditions: ['browser'],
        dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals'],
        alias: { '~': join(root, 'app') }
      },
      worker: { rolldownOptions: { external: [engines] } },
      build: {
        write: false,
        minify: true,
        rolldownOptions: {
          input: fixture,
          // The web adapter loads lazily and the render never reaches it; bundled, Rolldown keeps
          // it in a chunk of its own, which IIFE output can't have.
          external: [/\/ide-runtime\/src\/webAdapter\.ts$/, engines],
          output: { format: 'iife', globals: () => '{}' }
        }
      }
    })
    const output = Array.isArray(result) ? result.flatMap(item => item.output) : result.output
    dom = new JSDOM('<!doctype html><body></body>', {
      runScripts: 'outside-only',
      url: 'http://localhost/'
    })
    dom.window.matchMedia = () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {}
    })
    // jsdom lacks the navigation timing ui-sdk's dialog reads.
    dom.window.performance.getEntriesByType = () => []
    dom.window.eval(output.find(item => item.type === 'chunk' && item.isEntry).code)
    for (let turn = 0; turn < 20 && !dom.window.ready; turn++)
      await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(dom.window.ready, true, 'the production graph settled')
    const document = dom.window.document
    for (const name of ['slash', 'menu', 'maximize-2', 'chevrons-up-down', 'plug', 'arrow-up'])
      assert.ok(document.querySelector('[data-icon="' + name + '"]'), name + ' is exercised')
    assert.deepEqual(
      [...document.querySelectorAll('[data-missing]')].map(element =>
        element.getAttribute('data-icon')
      ),
      [],
      'all rendered icons resolve, including boolean empty attributes'
    )
    dom.window.dispose()
  } finally {
    dom?.window.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
