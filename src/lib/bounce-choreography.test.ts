import { describe, expect, it } from 'vitest'
import type { BounceHit, BounceProfile } from './bounce'
import { choreograph, findPulse, sampleMotion } from './bounce-choreography'

const SECONDS = 24

function profile(hits: BounceHit[], levels: { loudness?: (seconds: number) => number, zones?: (seconds: number) => number } = {}): BounceProfile {
  const lane = (level: (seconds: number) => number = () => 0.7) => (
    Uint8Array.from({ length: SECONDS * 40 }, (_, index) => Math.round(255 * level(index / 40)))
  )
  return {
    algorithmVersion: 3,
    frameMs: 25,
    durationMs: SECONDS * 1000,
    hits: [...hits].sort((a, b) => a.timeMs - b.timeMs),
    loudness: lane(levels.loudness),
    zones: Array.from({ length: 5 }, () => lane(levels.zones)),
  }
}

function every(periodMs: number, band: number, strength = 1, offsetMs = 0): BounceHit[] {
  return Array.from({ length: Math.floor((SECONDS * 1000 - offsetMs) / periodMs) }, (_, index) => (
    { timeMs: offsetMs + index * periodMs, band, strength }
  ))
}

function peak(curve: Float32Array, fromMs: number, toMs: number) {
  return Math.max(...curve.subarray(fromMs / 10, toMs / 10))
}

describe('choreograph', () => {
  it('peaks on the kick and settles before the next one, at any tempo', () => {
    for (const period of [350, 500, 900]) {
      const { impact } = choreograph(profile(every(period, 0)))
      const kick = period * 10
      const window = [...impact.subarray(kick / 10 - 10, kick / 10 + 10)]
      const latency = (window.indexOf(Math.max(...window)) - 10) * 10
      expect(latency).toBeGreaterThanOrEqual(0)
      expect(latency).toBeLessThanOrEqual(30)
      expect(peak(impact, kick, kick + 100)).toBeGreaterThan(0.6)
      expect(impact[(kick + period - 60) / 10]).toBeLessThan(0.12)
    }
  })

  it('recoils past rest without swinging visibly', () => {
    const { impact } = choreograph(profile(every(900, 0)))
    expect(Math.min(...impact)).toBeLessThan(-0.02)
    expect(Math.min(...impact)).toBeGreaterThan(-0.2)
  })

  it('moves harder in a drop than in the breakdown before it', () => {
    const { impact } = choreograph(profile(every(500, 0), { loudness: seconds => seconds < 12 ? 0.6 : 0.85 }))
    expect(peak(impact, 14_000, 20_000)).toBeGreaterThan(peak(impact, 3000, 9000) * 1.7)
  })

  it('keeps full motion in a track whose level never changes', () => {
    const { impact } = choreograph(profile(every(500, 0), { loudness: () => 0.5 }))
    expect(peak(impact, 4000, 8000)).toBeGreaterThan(0.6)
  })

  it('answers kicks with scale and snares with alternating tilt', () => {
    const motion = choreograph(profile([...every(1000, 0), ...every(1000, 1, 1, 500)]))
    expect(peak(motion.impact, 5000, 5100)).toBeGreaterThan(peak(motion.impact, 5500, 5600) * 1.5)
    expect(Math.abs(motion.tilt[502])).toBeLessThan(0.2)
    expect(Math.abs(motion.tilt[552])).toBeGreaterThan(0.5)
    expect(Math.sign(motion.tilt[552])).toBe(-Math.sign(motion.tilt[652]))
  })

  it('does not mistake the click of a kick for a snare', () => {
    const { tilt } = choreograph(profile([...every(500, 0), ...every(500, 1, 0.8, 10)]))
    expect(peak(tilt, 0, SECONDS * 1000)).toBe(0)
  })

  it('lets plucks lead a track without kicks', () => {
    const plucks = every(1000, 1, 1, 500)
    const alone = choreograph(profile(plucks))
    const behind = choreograph(profile([...every(1000, 0), ...plucks]))
    expect(peak(alone.impact, 5500, 5600)).toBeGreaterThan(peak(behind.impact, 5500, 5600) * 1.4)
  })

  it('breathes with the level when nothing is struck', () => {
    const swell = (seconds: number) => 0.45 + 0.35 * Math.sin(seconds * Math.PI / 4)
    const { impact, body } = choreograph(profile([], { zones: swell }))
    expect(peak(impact, 0, SECONDS * 1000)).toBe(0)
    const settled = body.subarray(400, 2000)
    expect(Math.max(...settled) - Math.min(...settled)).toBeGreaterThan(0.5)
  })

  it('favors hits that repeat with the groove over a stray one', () => {
    const stray = { timeMs: 12_250, band: 0, strength: 0.8 }
    const { impact } = choreograph(profile([...every(500, 0, 0.8), stray]))
    expect(peak(impact, 12_500, 12_600)).toBeGreaterThan(peak(impact, 12_250, 12_350) * 1.8)
  })

  describe('color zones', () => {
    const zone = (index: number) => index + 3
    const quiet = { zones: () => 0 }

    it('lights only the zone that was hit, on time', () => {
      const { glow, rise } = choreograph(profile(every(500, zone(1)), quiet))
      for (const [area, curve] of glow.entries()) {
        const lit = area === 2 || area === 3
        expect(peak(curve, 5000, 6100) > 0.5, `area ${area}`).toBe(lit)
        expect(peak(rise[area], 5000, 6100) > 0.5, `area ${area}`).toBe(lit)
      }
      const hit = [...glow[2].subarray(400, 600)]
      expect(hit.indexOf(Math.max(...hit)) % 50).toBeLessThanOrEqual(3)
    })

    it('passes consecutive hits from side to side', () => {
      const { glow: [left, right] } = choreograph(profile(every(500, zone(0)), quiet))
      const leads = [5000, 5500, 6000, 6500].map(time => peak(left, time, time + 60) > peak(right, time, time + 60) * 1.5)
      expect(leads).toEqual([leads[0], !leads[0], leads[0], !leads[0]])
      expect(peak(left, 5000, 5060)).not.toBeCloseTo(peak(left, 5500, 5560), 1)
    })

    it('springs back past rest and lets low zones linger', () => {
      const { glow, rise } = choreograph(profile([...every(1500, zone(0)), ...every(1500, zone(4))], quiet))
      expect(Math.min(...rise[0])).toBeLessThan(-0.02)
      const tail = (area: number) => Math.max(glow[area][470], glow[area + 1][470])
      expect(tail(0)).toBeGreaterThan(tail(8) * 1.4)
    })

    it('keeps a held note glowing softly without hits', () => {
      const { glow } = choreograph(profile([]))
      expect(glow[4][1000]).toBeGreaterThan(0.08)
      expect(glow[4][1000]).toBeLessThan(0.4)
    })
  })

  it('goes dark in silence and stays bounded in the densest track', () => {
    const dense = [0, 1, 2, 3, 4, 5, 6, 7].flatMap(band => every(100, band))
    const motion = choreograph(profile(dense, { loudness: seconds => seconds < 12 ? 1 : 0 }))
    for (const curve of [motion.impact, motion.tilt, motion.body, ...motion.glow, ...motion.rise]) {
      expect(curve.every(value => Math.abs(value) <= 1)).toBe(true)
    }
    expect(Math.max(...motion.glow.map(curve => peak(curve, 14_000, 23_000)))).toBe(0)
    expect(peak(motion.impact, 14_000, 23_000)).toBe(0)
    expect(sampleMotion(motion, 999)).toMatchObject({ impact: 0, tilt: 0, glow: new Array(10).fill(0) })
  })
})

describe('findPulse', () => {
  it('finds the beat of a steady pattern', () => {
    const { periodMs, confidence } = findPulse([...every(480, 0), ...every(960, 1, 1, 480)], SECONDS * 1000)
    expect([480, 960]).toContain(periodMs)
    expect(confidence).toBeGreaterThan(0.8)
  })

  it('claims no beat without hits', () => {
    expect(findPulse([], SECONDS * 1000)).toEqual({ periodMs: 0, confidence: 0 })
  })
})
