// @vitest-environment jsdom
import { act, createElement, useEffect, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { RESTING_ZONES, type ZoneColor, type ZoneFrame } from '@/lib/color-zones'
import { useFullscreenStore } from '@/stores/fullscreen-store'
import type { BounceProfileResponse } from '@/types'
import { useArtworkBounce, type BounceStatus } from './use-artwork-bounce'

vi.mock('@/lib/api', () => ({ api: { getTrackBounceProfile: vi.fn() } }))
const painted = vi.hoisted(() => ({ frame: null as ZoneFrame | null, colors: [] as ZoneColor[] }))
vi.mock('@/lib/color-zones', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/color-zones')>(),
  ZonePainter: class {
    setColors(colors: ZoneColor[]) { painted.colors = colors }
    paint(frame: ZoneFrame) { painted.frame = frame }
  },
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }))

let root: Root
let container: HTMLDivElement
let now: number
let frames: Map<number, FrameRequestCallback>
let nextFrame: number
let reduced: boolean

const COLORS: ZoneColor[] = []
let status: BounceStatus

function Harness({ trackId = 1, currentTime = 0, playing = true, zoneColors = COLORS }: { trackId?: number, currentTime?: number, playing?: boolean, zoneColors?: ZoneColor[] }) {
  const elementRef = useRef<HTMLDivElement>(null)
  const zonesRef = useRef(document.createElement('canvas'))
  const zoneLightRef = useRef(document.createElement('canvas'))
  useEffect(() => {
    const artwork = document.createElement('div')
    artwork.dataset.artwork = 'true'
    elementRef.current = artwork
    container.append(artwork)
    return () => artwork.remove()
  }, [])
  const current = useArtworkBounce({ trackId, currentTime, isActuallyPlaying: playing, elementRef, zonesRef, zoneLightRef, zoneColors })
  useEffect(() => {
    status = current
  }, [current])
  return null
}

const encode = (bytes: ArrayLike<number>) => btoa(String.fromCharCode(...Array.from(bytes)))

function encodeHits(hits: { timeMs: number, band: number, strength?: number }[]) {
  return encode(hits.flatMap(({ timeMs, band, strength = 255 }) => [timeMs & 255, timeMs >> 8, 0, 0, band, strength]))
}

/** Ten seconds with a kick every half second, in the artwork and in the sub zone. */
function ready(hits = Array.from({ length: 40 }, (_, index) => ({ timeMs: (index >> 1) * 500, band: index % 2 * 3 }))): Extract<BounceProfileResponse, { status: 'ready' }> {
  const lane = (value: number, count = 1) => encode(new Uint8Array(400 * count).fill(value))
  return { status: 'ready', algorithmVersion: 5, frameMs: 25, durationMs: 10_000, loudnessData: lane(220), hitData: encodeHits(hits), bassData: lane(0, 2), midData: lane(0, 2), trebleData: lane(0) }
}

async function mount(props = {}) {
  await act(async () => {
    root.render(createElement(Harness, props))
  })
}

function advance(milliseconds: number) {
  const end = now + milliseconds
  while (now < end) {
    now += 16
    const callbacks = [...frames.values()]
    frames.clear()
    callbacks.forEach(callback => callback(now))
  }
}

const artwork = () => container.querySelector<HTMLElement>('[data-artwork]')!
const glow = (zone: number) => Math.max(painted.frame!.glow[zone * 2], painted.frame!.glow[zone * 2 + 1])
const scale = () => Number(artwork().style.transform.match(/scale\(([\d.]+)\)/)![1])
const tilt = () => Number(artwork().style.transform.match(/rotate\((-?[\d.]+)deg\)/)![1])

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  reduced = false
  now = 1000
  frames = new Map()
  nextFrame = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  vi.stubGlobal('matchMedia', () => ({ matches: reduced, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  useFullscreenStore.setState({ bounce: { enabled: true } })
  vi.mocked(api.getTrackBounceProfile).mockResolvedValue(ready())
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  expect(frames.size).toBe(0)
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('fullscreen dynamic lifecycle', () => {
  it('moves and lights up on a kick, then falls back before the next one', async () => {
    await mount()
    advance(2016)
    expect(scale()).toBeGreaterThan(1.05)
    expect(glow(0)).toBeGreaterThan(0.5)
    for (const zone of [1, 2, 3, 4]) expect(glow(zone)).toBe(0)
    advance(384)
    expect(scale()).toBeLessThan(1.02)
  })

  it('tilts on a snare to alternating sides', async () => {
    vi.mocked(api.getTrackBounceProfile).mockResolvedValue(ready([
      ...Array.from({ length: 10 }, (_, index) => ({ timeMs: index * 1000, band: 0 })),
      ...Array.from({ length: 9 }, (_, index) => ({ timeMs: index * 1000 + 500, band: 1 })),
    ].sort((a, b) => a.timeMs - b.timeMs)))
    await mount()
    advance(2528)
    const first = tilt()
    advance(1008)
    expect(Math.abs(first)).toBeGreaterThan(0.4)
    expect(Math.sign(tilt())).toBe(-Math.sign(first))
  })

  it('settles on pause, stops drawing, and picks up again on resume', async () => {
    await mount()
    advance(2016)
    await mount({ currentTime: 2.016, playing: false })
    advance(2500)
    expect(scale()).toBe(1)
    expect(glow(0)).toBe(0)
    expect(frames.size).toBe(0)
    await mount({ currentTime: 2.016, playing: true })
    advance(1504)
    expect(scale()).toBeGreaterThan(1.05)
  })

  it('resets when disabled', async () => {
    await mount()
    advance(2016)
    await act(async () => useFullscreenStore.getState().setBounceEnabled(false))
    expect(scale()).toBe(1)
    expect(glow(0)).toBe(0)
    expect(painted.frame).toBe(RESTING_ZONES)
    expect(frames.size).toBe(0)
  })

  it('picks up at once when switched back on, without analyzing again', async () => {
    await mount()
    await act(async () => useFullscreenStore.getState().setBounceEnabled(false))
    await act(async () => useFullscreenStore.getState().setBounceEnabled(true))
    expect(status).toBe('ready')
    expect(api.getTrackBounceProfile).toHaveBeenCalledOnce()
  })

  it('keeps artwork stationary while analysis is unavailable', async () => {
    vi.mocked(api.getTrackBounceProfile).mockResolvedValue({ status: 'unavailable' })
    await mount()
    advance(2000)
    expect(scale()).toBe(1)
    expect(glow(0)).toBe(0)
    expect(frames.size).toBe(0)
  })

  describe('while a track is being analyzed', () => {
    let finish!: (response: BounceProfileResponse) => void
    beforeEach(() => {
      vi.mocked(api.getTrackBounceProfile).mockReturnValue(new Promise(done => (finish = done)))
    })
    const everyZoneLitWithin = (milliseconds: number) => {
      const lit = new Set<number>()
      for (let elapsed = 0; elapsed < milliseconds; elapsed += 64) {
        advance(64)
        for (const zone of [0, 1, 2, 3, 4]) if (glow(zone) > 0.4) lit.add(zone)
      }
      return lit.size === 5
    }

    it('sends a wave through every zone, even before playback starts', async () => {
      await mount({ playing: false })
      expect(status).toBe('preparing')
      advance(2000)
      expect(everyZoneLitWithin(4000)).toBe(true)
      expect(scale()).toBeLessThan(1.031)
    })

    it('hands over to the real motion without a jump', async () => {
      await mount()
      advance(4000)
      const path = [scale()]
      await act(async () => finish(ready([{ timeMs: 9000, band: 0 }])))
      expect(status).toBe('ready')
      for (let frame = 0; frame < 120; frame++) {
        advance(16)
        path.push(scale())
      }
      expect(Math.max(...path.slice(1).map((value, index) => Math.abs(value - path[index])))).toBeLessThan(0.003)
      advance(1500)
      expect(glow(3)).toBeLessThan(0.05)
    })

    it('fades out and stops when there is nothing to show', async () => {
      await mount()
      advance(3000)
      await act(async () => finish({ status: 'unavailable' }))
      expect(status).toBe('unavailable')
      expect(scale()).not.toBe(1)
      advance(4000)
      expect(scale()).toBe(1)
      expect(painted.frame).toBe(RESTING_ZONES)
      expect(frames.size).toBe(0)
    })

    it('tries again when switched off and on', async () => {
      await mount()
      await act(async () => finish({ status: 'unavailable' }))
      await act(async () => useFullscreenStore.getState().setBounceEnabled(false))
      expect(status).toBe('off')
      vi.mocked(api.getTrackBounceProfile).mockResolvedValue(ready())
      await act(async () => useFullscreenStore.getState().setBounceEnabled(true))
      expect(status).toBe('ready')
    })
  })

  it('ignores stale analysis after switching tracks', async () => {
    let resolve!: (response: BounceProfileResponse) => void
    vi.mocked(api.getTrackBounceProfile).mockReturnValueOnce(new Promise(done => (resolve = done)))
    await mount()
    vi.mocked(api.getTrackBounceProfile).mockResolvedValue({ status: 'unavailable' })
    await mount({ trackId: 2 })
    await act(async () => resolve(ready()))
    advance(1200)
    expect(glow(0)).toBe(0)
    expect(frames.size).toBe(0)
  })

  it('respects reduced motion without requesting analysis', async () => {
    reduced = true
    await mount()
    expect(api.getTrackBounceProfile).not.toHaveBeenCalled()
    expect(frames.size).toBe(0)
    expect(glow(0)).toBe(0)
  })

  it('rejects incomplete profile lanes', async () => {
    vi.mocked(api.getTrackBounceProfile).mockResolvedValue({ ...ready(), bassData: '' })
    await mount()
    expect(status).toBe('unavailable')
    vi.mocked(api.getTrackBounceProfile).mockResolvedValue({ ...ready(), midData: ready().trebleData })
    await mount({ trackId: 2 })
    expect(status).toBe('unavailable')
    advance(100)
    expect(frames.size).toBe(0)
  })

  it('paints new artwork colors at rest, without an animation', async () => {
    vi.mocked(api.getTrackBounceProfile).mockResolvedValue({ status: 'unavailable' })
    await mount()
    advance(100)
    painted.frame = null
    const colors: ZoneColor[] = [{ active: [1, 2, 3], peak: [4, 5, 6] }]
    await mount({ zoneColors: colors })
    expect(painted.colors).toBe(colors)
    expect(painted.frame).toBe(RESTING_ZONES)
  })

  it('drops the old pose when seeking', async () => {
    await mount()
    advance(2016)
    expect(scale()).toBeGreaterThan(1.05)
    await mount({ currentTime: 6 })
    advance(16)
    expect(scale()).toBeLessThan(1.02)
    expect(glow(0)).toBeLessThan(0.2)
    advance(1008)
    expect(scale()).toBeGreaterThan(1.05)
  })

  it('stays on the beat when position reports arrive late', async () => {
    await mount()
    for (let elapsed = 160; elapsed <= 2880; elapsed += 160) {
      advance(160)
      await mount({ currentTime: (elapsed - (elapsed % 480) / 16) / 1000 })
    }
    const path: number[] = []
    for (let frame = 0; frame < 16; frame++) {
      advance(16)
      path.push(scale())
    }
    // The kick at 3 s is 120 ms away from the first sampled frame.
    const hit = path.indexOf(Math.max(...path)) * 16 + 2896
    expect(Math.abs(hit - 3015)).toBeLessThan(45)
  })

  it('settles after the analyzed track ends', async () => {
    await mount({ currentTime: 8 })
    advance(1024)
    expect(glow(0)).toBeGreaterThan(0.3)
    advance(4000)
    expect(glow(0)).toBe(0)
    expect(scale()).toBe(1)
    expect(frames.size).toBe(0)
  })
})
