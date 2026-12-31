import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pause } from './chromium.mjs'

/** Where Playwright keeps the browsers that it installed. */
const CACHE = join(homedir(), 'Library/Caches/ms-playwright')
const PROGRAM = 'Playwright.app/Contents/MacOS/Playwright'
/** Runs the browser and removes all that it leaves, even when the bench crashes. */
const RUN = fileURLToPath(new URL('webkit.sh', import.meta.url))
const LONGEST_ANSWER_MS = 20_000
/** What the bits of `modifiers` and `buttons` mean here. */
const MODIFIERS = { shift: 1, ctrl: 2, alt: 4, meta: 8 }
const BUTTONS = { left: 1, right: 2 }
/** What macOS makes of a key in a text field. Without it, the field ignores the key. */
const COMMANDS = {
  Backspace: ['deleteBackward:'],
  Enter: ['insertNewline:'],
  Escape: ['cancelOperation:'],
  ArrowUp: ['moveUp:'],
  ArrowDown: ['moveDown:'],
  ArrowLeft: ['moveLeft:'],
  ArrowRight: ['moveRight:']
}
/** Holds in the web view of macOS, and only there does the app take its path for a computer. */
const LIKE_THE_MAC_APP =
  'matchMedia("(hover: hover) and (pointer: fine)").matches && !("ontouchstart" in window)'

async function findWebKit() {
  const installed = existsSync(CACHE) ? await readdir(CACHE) : []
  const builds = installed.filter(name => /^webkit-\d+$/.test(name))
  const newest = builds.sort((a, b) => b.split('-')[1] - a.split('-')[1])[0]
  const folder = process.env.WEBKIT_PATH ?? (newest && join(CACHE, newest))
  if (!folder || !existsSync(join(folder, PROGRAM)))
    throw new Error(
      'No WebKit found. Set WEBKIT_PATH to the folder of a Playwright WebKit for macOS.'
    )
  return folder
}

/**
 * One page of a fresh WebKit without a window, with the same methods as the page of `openBrowser`.
 * It is Playwright's build, because Safari and the web view of macOS can't be controlled unseen.
 */
export async function openWebKit({ size = '1400,1000', scale = 2 } = {}) {
  const [width, height] = size.split(',').map(Number)
  const folder = await findWebKit()
  const profile = await mkdtemp(join(tmpdir(), 'salp-bench-webkit-'))
  const child = spawn('/bin/sh', [RUN, folder, profile], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']
  })
  const [, , , toBrowser, fromBrowser] = child.stdio
  const ended = new Promise(resolve => child.once('exit', resolve))
  const page = { onevent: undefined }
  const waiting = new Map()
  let lastId = 0
  /** The page as the browser knows it, and the process that shows it. A new site gets a new process. */
  let pageProxyId, targetId

  const answer = ({ id, result, error }) => {
    const request = waiting.get(id)
    if (!request) return
    waiting.delete(id)
    clearTimeout(request.timer)
    if (error) request.reject(new Error(`${request.method}: ${error.message}`))
    else request.resolve(result)
  }
  const receive = message => {
    const { id, method, params } = message
    if (id) return answer(message)
    if (method === 'Playwright.pageProxyCreated')
      pageProxyId ??= params.pageProxyInfo?.pageProxyId ?? params.pageProxyId
    else if (method === 'Target.targetCreated') {
      const { targetInfo } = params
      if (targetInfo.type === 'page' && !targetInfo.isProvisional) targetId = targetInfo.targetId
      if (targetInfo.type === 'page')
        // Without it, media queries take the page for one on a phone. Every process has its own.
        sendTo(targetInfo.targetId, 'Page.setTouchEmulationEnabled', { enabled: false }).catch(
          () => {}
        )
      // Each one waits until its debugger is ready.
      if (targetInfo.isPaused)
        sendInput('Target.resume', { targetId: targetInfo.targetId }).catch(() => {})
    } else if (method === 'Target.didCommitProvisionalTarget') targetId = params.newTargetId
    else if (method === 'Target.dispatchMessageFromTarget') {
      const inner = JSON.parse(params.message)
      if (inner.id) answer(inner)
      else page.onevent?.(inner)
    }
  }
  let unfinished = ''
  fromBrowser.setEncoding('utf8').on('data', data => {
    const messages = (unfinished + data).split('\0')
    unfinished = messages.pop()
    for (const message of messages) receive(JSON.parse(message))
  })
  toBrowser.on('error', () => {})
  child.on('exit', () => {
    for (const { reject, timer } of waiting.values()) {
      clearTimeout(timer)
      reject(new Error('The browser closed.'))
    }
    waiting.clear()
  })

  const request = (method, write) =>
    new Promise((resolve, reject) => {
      const id = ++lastId
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new Error(`The browser did not answer: ${method}`))
      }, LONGEST_ANSWER_MS)
      waiting.set(id, { method, resolve, reject, timer })
      write(id)
    })
  const post = message => toBrowser.write(`${JSON.stringify(message)}\0`)
  /** To the browser itself. */
  const sendBrowser = (method, params = {}) => request(method, id => post({ id, method, params }))
  /** To what holds the page, which passes on what the mouse and the keys do. */
  const sendInput = (method, params = {}) =>
    request(method, id => post({ id, method, params, pageProxyId }))
  const sendTo = (targetId, method, params = {}) =>
    request(method, id => {
      const message = JSON.stringify({ id, method, params })
      post({
        id: ++lastId,
        method: 'Target.sendMessageToTarget',
        params: { targetId, message },
        pageProxyId
      })
    })
  const send = (method, params) => sendTo(targetId, method, params)

  const evaluate = async expression => {
    // Only an object that stays in the page can be awaited there.
    let answer = await send('Runtime.evaluate', { expression: `Promise.resolve(${expression})` })
    if (!answer.wasThrown)
      answer = await send('Runtime.awaitPromise', {
        promiseObjectId: answer.result.objectId,
        returnByValue: true
      })
    if (answer.wasThrown) throw new Error(answer.result.description)
    return answer.result.value
  }
  /** Opens a page and waits until `ready`, an expression, holds there. */
  const load = async (url, ready = 'window.bench?.isReady') => {
    await sendBrowser('Playwright.navigate', { url, pageProxyId })
    // The page before may still answer, in another process.
    const isReady = `location.href.startsWith(${JSON.stringify(url)}) && !!(${ready})`
    while (!(await evaluate(isReady).catch(() => false))) await pause(20)
  }

  const bits = (names, values) => names.reduce((sum, name) => sum | values[name], 0)
  const mouse = (type, [x, y], { button = 'none', buttons, clickCount = 0 } = {}) =>
    sendInput('Input.dispatchMouseEvent', {
      type,
      x: Math.round(x),
      y: Math.round(y),
      button,
      buttons: buttons ?? (type === 'down' ? BUTTONS[button] : 0),
      clickCount
    })
  const wheel = async ([x, y], deltaY) => {
    await send('Page.updateScrollingState')
    await sendInput('Input.dispatchWheelEvent', {
      x: Math.round(x),
      y: Math.round(y),
      deltaX: 0,
      deltaY
    })
  }
  const press = async ({ key, code, keyCode, text, modifiers = [] }) => {
    const event = {
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      modifiers: bits(modifiers, MODIFIERS)
    }
    await sendInput('Input.dispatchKeyEvent', {
      type: 'keyDown',
      text,
      macCommands: modifiers.length ? undefined : COMMANDS[key],
      ...event
    })
    await sendInput('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
  }
  const insertText = text => send('Page.insertText', { text })

  /**
   * Records what the main thread does during `step`, in milliseconds: its tasks, the events that
   * the page got and when each frame was handed over. `waits` tells how long each of these frames
   * then took in the process that draws. The clock is not rounded, unlike the one of the page.
   */
  const trace = async step => {
    const tasks = []
    const events = []
    const composites = []
    const add = ({ startTime, endTime, type, data }) => {
      if (endTime === undefined) return
      const task = { start: startTime * 1000, end: endTime * 1000, name: type }
      if (type === 'Composite') composites.push(task)
      else tasks.push(task)
      if (type === 'EventDispatch') events.push({ type: data.type, start: task.start })
    }
    page.onevent = ({ method, params }) => {
      if (method === 'Timeline.eventRecorded') add(params.record)
      // Promises and calls into scripts that the timeline leaves out.
      else if (method === 'ScriptProfiler.trackingUpdate')
        add({ ...params.event, type: `Script${params.event.type}` })
      else if (method === 'Heap.garbageCollected') add({ ...params.collection, type: 'Garbage' })
    }
    await send('Timeline.start', { maxCallStackDepth: 0 })
    await send('ScriptProfiler.startTracking', { includeSamples: false })
    await step()
    await send('ScriptProfiler.stopTracking')
    await send('Timeline.stop')
    page.onevent = undefined
    // Such a record lasts until another process has drawn the frame. The main thread is free again
    // once it has painted, which is recording what to draw.
    const paints = tasks.filter(task => task.name === 'Paint')
    const waits = []
    const frames = composites.map(({ start, end, name }) => {
      const own = paints.filter(paint => paint.start >= start && paint.start < end)
      const free = own.length ? Math.max(...own.map(paint => paint.end)) : end
      tasks.push({ start, end: free, name })
      waits.push(end - free)
      return free
    })
    return { tasks, events, frames, waits }
  }

  /** The whole page as a PNG. */
  const screenshot = async () => {
    const { dataURL } = await sendBrowser('Playwright.takePageScreenshot', {
      pageProxyId,
      x: 0,
      y: 0,
      width,
      height
    })
    return Buffer.from(dataURL.slice(dataURL.indexOf(',') + 1), 'base64')
  }

  const prepare = async () => {
    // `Page` starts the clock of the records. A page that kept its process has them all already.
    for (const command of ['Page.enable', 'Timeline.enable', 'Heap.enable'])
      await send(command).catch(() => {})
    await send('Timeline.setInstruments', { instruments: [] })
  }
  const close = async () => {
    await Promise.race([sendBrowser('Playwright.close').catch(() => {}), pause(2000)])
    // The browser ends with its pipe, and then what it left is removed.
    toBrowser.end()
    await Promise.race([ended, pause(10_000)])
  }

  await sendBrowser('Playwright.enable')
  for (let attempt = 0; !targetId; attempt++) {
    if (attempt === 500) throw new Error('The browser did not start.')
    await pause(20)
  }
  await sendInput('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    fixedLayout: false,
    deviceScaleFactor: scale
  })
  await sendInput('Emulation.setActiveAndFocused', { active: true })
  const loadAndPrepare = async (url, ready) => {
    await load(url, ready)
    // The app would show what it shows on a phone, without a sign of it in the numbers.
    if (!(await evaluate(LIKE_THE_MAC_APP)))
      throw new Error('WebKit takes this page for one on a phone: it reports touch, or no mouse.')
    await prepare()
  }
  return Object.assign(page, {
    send,
    sendBrowser,
    screenshot,
    evaluate,
    load: loadAndPrepare,
    mouse,
    wheel,
    press,
    insertText,
    trace,
    close
  })
}
