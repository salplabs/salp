const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const v = require('vscode')
const command = (id, ...args) => v.commands.executeCommand(id, ...args)

async function until(label, ready, interval = 50) {
  const end = Date.now() + 30000
  while (Date.now() < end) {
    if (await ready()) return
    await delay(interval)
  }
  throw Error('Timed out waiting for ' + label)
}

function uri(folder, name = 'en_US') {
  return v.Uri.joinPath(folder.uri, 'RP/texts', name + '.lang')
}

async function hover(folder) {
  const results = await command('vscode.executeHoverProvider', uri(folder), new v.Position(0, 3))
  return results.flatMap(h => h.contents.map(c => c.value)).join(' ')
}

async function open(folder) {
  const doc = await v.workspace.openTextDocument(uri(folder))
  await v.window.showTextDocument(doc)
  await until(folder.name + ' indexed', async () =>
    (await hover(folder)).includes(folder.name + '-translation')
  )
  return doc
}

async function measure(folder, launchMs) {
  const start = performance.now()
  const doc = await open(folder)
  const firstHoverMs = performance.now() - start
  const samples = []
  for (let i = 0; i < 20; i++) {
    const edit = new v.WorkspaceEdit()
    edit.insert(doc.uri, new v.Position(0, doc.lineAt(0).text.length), 'x')
    const before = performance.now()
    assert.ok(await v.workspace.applyEdit(edit))
    const expected = 'Demo' + 'x'.repeat(i + 1)
    await until('fresh hover ' + expected, async () => (await hover(folder)).includes(expected), 5)
    samples.push(performance.now() - before)
  }
  samples.sort((a, b) => a - b)
  console.log(
    'Salp VS Code timings',
    JSON.stringify({
      vscode: v.version,
      platform: process.platform,
      extraFunctions: 1500,
      launchMs,
      firstHoverMs: Math.round(firstHoverMs),
      edits: samples.length,
      medianMs: (samples[9] + samples[10]) / 2,
      p95Ms: samples[18]
    })
  )
  await command('workbench.action.files.revert')
}

// VS Code ignores typing in an unfocused window, so tests must not depend on
// which window is in front. The connection has to close before VS Code can quit.
async function withFocus(run) {
  const targets = await fetch(`http://127.0.0.1:${process.env.SALP_TEST_DEBUG_PORT}/json`)
  const page = (await targets.json()).find(t => t.type === 'page' && t.url.includes('workbench'))
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = reject
  })
  try {
    const enabled = new Promise(resolve => (socket.onmessage = resolve))
    socket.send(
      JSON.stringify({
        id: 1,
        method: 'Emulation.setFocusEmulationEnabled',
        params: { enabled: true }
      })
    )
    await enabled
    await run()
  } finally {
    socket.close()
  }
}

async function checkJsonEditing(folder) {
  const file = v.Uri.joinPath(folder.uri, 'BP/entities/diver.json')
  await v.workspace.fs.createDirectory(v.Uri.joinPath(folder.uri, 'BP/entities'))
  const prefix =
    '{"format_version":"1.21.90","minecraft:entity":{"description":{"identifier":"reef:diver"'
  fs.writeFileSync(file.fsPath, prefix + '}}}')
  const doc = await v.workspace.openTextDocument(file)
  await checkSeparator(doc, prefix, ',')
  const jsonc = await v.languages.setTextDocumentLanguage(doc, 'jsonc')
  await checkSeparator(jsonc, prefix, ', ')
}

async function checkSeparator(doc, prefix, separator) {
  const editor = await v.window.showTextDocument(doc)
  const pos = doc.positionAt(prefix.length)
  editor.selection = new v.Selection(pos, pos)
  for (const text of separator) await command('type', { text })
  const at = editor.selection.active
  const completions = await command('vscode.executeCompletionItemProvider', doc.uri, at)
  assert.ok(
    completions.items.some(item => JSON.stringify(item.label).includes('animations')),
    'manual completion should still offer the animations property'
  )
  // Exercise the same accept command that Enter would dispatch if the menu opened.
  await delay(500)
  await command('acceptSelectedSuggestion')
  assert.equal(
    doc.getText(),
    prefix + separator + '}}}',
    'layout edits should leave no suggestion selected'
  )
  await command('type', { text: '\n' })
  assert.equal(editor.selection.active.line, 1)
  // Provider results alone miss items that the menu filters out.
  for (const text of '"ani') await command('type', { text })
  await until('a suggestion for the quoted property', async () => {
    await command('acceptSelectedSuggestion')
    return doc.getText().includes('"animations": ')
  })
  await command('workbench.action.files.revert')
}

// The space after the colon closes the menu that the colon opened.
async function checkValue(folder) {
  const file = v.Uri.joinPath(folder.uri, 'BP/entities/diver.json')
  const doc = await v.workspace.openTextDocument(file)
  const editor = await v.window.showTextDocument(doc)
  const at = doc.positionAt(doc.getText().indexOf('"reef:diver"') + '"reef:diver"'.length)
  await editor.edit(edit => edit.insert(at, ',"is_spawnable"'))
  const end = doc.positionAt(doc.getText().indexOf('"is_spawnable"') + '"is_spawnable"'.length)
  editor.selection = new v.Selection(end, end)
  for (const text of ': ') await command('type', { text })
  await until('a value suggestion', async () => {
    await command('acceptSelectedSuggestion')
    return /"is_spawnable": (true|false)/.test(doc.getText())
  })
  await command('workbench.action.files.revert')
}

exports.run = async () => {
  const [reef, bay] = v.workspace.workspaceFolders
  await v.extensions.getExtension('salpland.salp-vscode').activate()
  const launchMs = Date.now() - Number(process.env.SALP_TEST_START)
  if (process.env.SALP_TEST_LARGE === '1') return measure(reef, launchMs)
  await withFocus(async () => {
    await checkJsonEditing(reef)
    await checkValue(reef)
  })
  await command('salp.projects.focus')
  await open(bay)
  const clicked = { kind: 'project', uri: reef.uri }
  await command('salp.check', clicked)
  assert.equal(v.window.activeTextEditor?.document.uri.toString(), uri(bay).toString())
  const errors = () =>
    v.languages
      .getDiagnostics(uri(reef))
      .filter(d => d.range.start.line === 1 && d.severity === v.DiagnosticSeverity.Error)
  await until('unopened project finding', () => errors().some(d => d.source === 'Salp Check'))
  await open(reef)
  await until(
    'live diagnostics replace check findings',
    () => errors().length === 1 && errors()[0].source === 'salp.lang'
  )
  fs.writeFileSync(uri(reef, 'de_DE').fsPath, 'demo.name=Changed\n')
  await until('unopened file update', async () => (await hover(reef)).includes('Changed'))
  assert.ok((await hover(bay)).includes('bay-translation'))
  const dev = () => v.tasks.taskExecutions.some(e => e.task.definition.action === 'dev')
  try {
    await command('salp.dev', clicked)
    await until('dev build', () => dev() && fs.existsSync(join(reef.uri.fsPath, 'target/playtest')))
  } finally {
    await command('salp.stopDev', clicked)
  }
  await until('dev stopped', () => !dev())
  const config = v.workspace.getConfiguration('salp.lsp', reef.uri)
  await config.update(
    'serverPath',
    join(reef.uri.fsPath, 'absent-salp'),
    v.ConfigurationTarget.WorkspaceFolder
  )
  await until('failed server detached', async () => !(await hover(reef)).includes('Changed'))
  assert.ok((await hover(bay)).includes('bay-translation'), 'sibling server should stay available')
  if (process.platform !== 'win32') {
    const hung = join(reef.uri.fsPath, 'hung-salp')
    fs.writeFileSync(hung, '#!/bin/sh\necho $$ > "$0.started"\nexec sleep 600\n', { mode: 0o755 })
    await config.update('serverPath', hung, v.ConfigurationTarget.WorkspaceFolder)
    await until(
      'hung server launched',
      () => fs.existsSync(hung + '.started') && fs.readFileSync(hung + '.started', 'utf8').trim()
    )
  }
  await config.update('serverPath', undefined, v.ConfigurationTarget.WorkspaceFolder)
  await until('automatic recovery', async () => (await hover(reef)).includes('Changed'))
  if (process.platform !== 'win32') {
    const pid = Number(fs.readFileSync(join(reef.uri.fsPath, 'hung-salp.started'), 'utf8'))
    await until('hung server killed', () => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    })
  }
  await command('salp.restart')
  await until('restart and reindex', async () => (await hover(bay)).includes('bay-translation'))
  console.log('Salp packaged extension workflows passed')
}
