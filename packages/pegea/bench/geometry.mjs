import { fileURLToPath } from 'node:url'
import { openBrowser, servePage } from './chromium.mjs'

await servePage(fileURLToPath(new URL('./geometry', import.meta.url)), async url => {
  const page = await openBrowser({ size: '390,800' })
  try {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false
    })
    await page.load(url, '!!window.check')
    if ((await page.evaluate('innerWidth')) !== 390) throw new Error('Expected a 390 px viewport')
    for (const gpu of [false, true]) {
      const errors = await page.evaluate(`check(${gpu})`)
      errors.push(...(await page.evaluate(`checkSuggestion(${gpu})`)))
      const { x, y } = await page.evaluate(`startPeek(${gpu})`)
      const start = await page.evaluate(`peekedLine(${y})`)
      for (const deltaY of [100, 200, -40])
        await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY })
      await page.evaluate('new Promise(resolve => setTimeout(resolve, 300))')
      const end = await page.evaluate(`peekedLine(${y})`)
      if (start.top !== 10000 || end.top !== 10260 || end.outer || !end.inside)
        errors.push('peek wheel ' + JSON.stringify([start, end]))
      errors.push(...(await page.evaluate('endPeek()')))
      for (const pointerType of ['mouse', 'pen']) {
        const { x, y, to } = await page.evaluate('startDrag(' + gpu + ')')
        const mouse = (type, x) =>
          page.send('Input.dispatchMouseEvent', {
            type,
            x,
            y,
            pointerType,
            button: 'left',
            buttons: type === 'mouseReleased' ? 0 : 1,
            clickCount: 1
          })
        await mouse('mousePressed', x)
        await mouse('mouseMoved', to)
        await mouse('mouseReleased', to)
        const result = await page.evaluate('endDrag()')
        if (result !== ' twoone') errors.push('drag ' + pointerType + ' ' + result)
      }
      if (gpu) console.log(await page.evaluate('transfer'))
      console.log(gpu ? 'GPU' : 'DOM', errors)
      if (errors.length) process.exitCode = 1
    }
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    const errors = await page.evaluate('checkSuggestion()')
    console.log('Touch', errors)
    if (errors.length) process.exitCode = 1
  } finally {
    await page.close()
  }
})
