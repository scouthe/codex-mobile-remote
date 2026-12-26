import { expect, it } from 'vitest'
import { desktopPoint, fitFrame } from './mirrorGeometry'

it('maps fitted, rotated, panned and scaled frames to the same window, excluding black bars', () => {
  const box = { width: 360, height: 720 }, image = { width: 800, height: 400 }
  const meta = { deviceWidth: 1600, deviceHeight: 800, pageScaleFactor: 2 }
  const flat = fitFrame(box, image, 1, { x: 0, y: 0 }, false)
  expect(desktopPoint({ x: 0, y: 120 }, flat, meta)).toBeUndefined()
  expect(desktopPoint({ x: 90, y: 0 }, flat, meta)).toEqual({ x: 600, y: 200 })
  const rotated = fitFrame(box, image, 2, { x: 50, y: -100 }, true)
  expect(desktopPoint({ x: 50, y: 260 }, rotated, meta)).toEqual({ x: 600, y: 200 })
})
