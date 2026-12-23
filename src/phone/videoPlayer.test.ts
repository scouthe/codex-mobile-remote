import { describe, expect, it } from 'vitest'
import { PhoneVideoPlayer } from './videoPlayer'

class FakeVideo {
  error: MediaError | null = null
  paused = false
  currentTime = 0
  seeking = false
  play() { this.paused = false; return Promise.resolve() }
  pause() { this.paused = true }
  removeAttribute() {}
  load() {}
  addEventListener() {}
}

class FakeBuffer extends EventTarget {
  removeCount = 0
  start = 0
  end = 10.42
  buffered = { length: 1, start: () => this.start, end: () => this.end }

  appendBuffer(): void {
    queueMicrotask(() => this.dispatchEvent(new Event('updateend')))
  }

  remove(_from: number, to: number): void {
    this.removeCount++
    this.start = to
    queueMicrotask(() => this.dispatchEvent(new Event('updateend')))
  }
}

describe('phone video playback buffering', () => {
  it('catches up after a stall without repeated seeks or per-frame buffer eviction', async () => {
    const video = new FakeVideo()
    video.currentTime = 10
    const player = new PhoneVideoPlayer(video as unknown as HTMLVideoElement, { format() {}, ready() {} })
    const buffer = new FakeBuffer()
    Object.assign(player, { buffer })
    const append = () => player['append'](new Uint8Array([1]))

    await append()
    expect(video.currentTime).toBeCloseTo(10.3)
    video.seeking = true
    buffer.end = 10.75
    await append()
    expect(video.currentTime).toBeCloseTo(10.3)
    video.seeking = false
    video.currentTime = 10.6
    await append()
    expect(video.currentTime).toBe(10.6)
    expect(buffer.removeCount).toBe(1)
    video.currentTime = 11.7
    buffer.end = 11.85
    await append()
    expect(buffer.removeCount).toBe(2)
  })
})
