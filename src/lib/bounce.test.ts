import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BOUNCE_SETTINGS,
  decodeHits,
  decodeProfileLane,
  followEnergy,
  parseBounceSettings,
  sampleProfileLane,
  steerClock,
} from './bounce'

describe('bounce settings', () => {
  it('preserves the old enabled preference and retires manual tuning', () => {
    expect(parseBounceSettings(null)).toEqual(DEFAULT_BOUNCE_SETTINGS)
    expect(parseBounceSettings(JSON.stringify({ enabled: true, strength: 140, balance: -20, smoothness: 42.6 }))).toEqual({ enabled: true })
  })

  it('recovers from invalid storage', () => {
    for (const value of ['{broken', 'null', 'false', '{"enabled":"yes"}']) {
      expect(parseBounceSettings(value)).toEqual(DEFAULT_BOUNCE_SETTINGS)
    }
  })
})

describe('profile sampling', () => {
  it('decodes and interpolates compact lanes without holding energy past EOF', () => {
    const lane = decodeProfileLane(btoa(String.fromCharCode(0, 128, 255)))
    expect([...lane]).toEqual([0, 128, 255])
    expect(sampleProfileLane(lane, 0.025, 50)).toBeCloseTo(64 / 255, 2)
    expect(sampleProfileLane(lane, 99, 50)).toBe(0)
    expect(sampleProfileLane(lane, Number.NaN, 50)).toBe(0)
  })

  it('decodes packed hits and drops damaged records', () => {
    const records = [0x10, 0x27, 0, 0, 0, 255, 0x74, 0x27, 0, 0, 2, 51, 0, 0, 0, 0, 9, 255, 0, 0, 0, 0, 7, 255, 1, 2]
    expect(decodeHits(btoa(String.fromCharCode(...records)))).toEqual([
      { timeMs: 10_000, band: 0, strength: 1 },
      { timeMs: 10_100, band: 2, strength: 0.2 },
      { timeMs: 0, band: 7, strength: 1 },
    ])
    expect(decodeHits('')).toEqual([])
  })

  it('has frame-rate independent attack/release and settles toward silence', () => {
    const full = followEnergy(0, 1, 32, 30, 230)
    const half = followEnergy(followEnergy(0, 1, 16, 30, 230), 1, 16, 30, 230)
    expect(full).toBeCloseTo(half)
    expect(followEnergy(1, 0, 1000, 30, 230)).toBeLessThan(0.02)
    expect(followEnergy(0, 1, 0, 30, 230)).toBe(0)
  })
})

describe('steerClock', () => {
  it('turns late, uneven reports into steady time', () => {
    const steps: number[] = []
    let clock = 0
    let reported = { seconds: 0, at: 0 }
    for (let frame = 1; frame <= 300; frame++) {
      const now = frame * 16
      // Reports land every ten frames, up to 30 ms late.
      if (frame % 10 === 0) reported = { seconds: (now - (frame % 40) * 0.75) / 1000, at: now }
      const next = steerClock(clock, reported.seconds + (now - reported.at) / 1000, 16)
      if (frame > 60) steps.push(next - clock)
      clock = next
    }
    expect(Math.min(...steps)).toBeGreaterThan(0.012)
    expect(Math.max(...steps)).toBeLessThan(0.020)
    expect(Math.abs(clock - 4.8)).toBeLessThan(0.03)
  })

  it('jumps when the difference is too large to ease away', () => {
    expect(steerClock(1, 5, 16)).toBe(5)
  })
})
