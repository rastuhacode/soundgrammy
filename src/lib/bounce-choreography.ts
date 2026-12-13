/** Turns an analyzed track into ready-made motion curves.
 *
 * The whole profile is known before a frame is drawn, so every hit can look
 * ahead: its recovery fits the gap before the next hit, its peak lands on the
 * attack instead of chasing it, and its size depends on the section around it.
 * Curves are pure functions of playback time. Seeking needs no state to reset.
 */
import { followEnergy, sampleProfileLane, type BounceHit, type BounceProfile } from '@/lib/bounce'
import { AREA_COUNT } from '@/lib/color-zones'

export const MOTION_STEP_MS = 10
const DRUM_BANDS = 3
const PULSE_LEAD_MS = 35
const PULSE_PEAK_MS = 20
const CHORD_WINDOW_MS = 45
const CROWD_WINDOW_MS = 190

export interface Choreography {
  length: number
  /** Kick-led punch, with a light recoil below zero. */
  impact: Float32Array
  /** Signed tilt from snares, claps and plucks, alternating sides. */
  tilt: Float32Array
  /** Slow swell that carries calm passages. */
  body: Float32Array
  /** Brightness of each color area: left, then right, from the lowest zone up. */
  glow: Float32Array[]
  /** Springy travel of the same areas. */
  rise: Float32Array[]
}

export interface MotionFrame {
  impact: number
  tilt: number
  body: number
  glow: number[]
  rise: number[]
}

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value))
const mix = (from: number, to: number, amount: number) => from + (to - from) * amount

function percentile(values: ArrayLike<number>, fraction: number): number {
  const sorted = Float32Array.from(values).sort()
  return sorted[Math.floor((sorted.length - 1) * fraction)] ?? 0
}

/** Centered moving average, so a section change is neither early nor late. */
function smooth(values: Float32Array, radiusMs: number): Float32Array {
  const radius = Math.max(1, Math.round(radiusMs / MOTION_STEP_MS))
  const prefix = new Float64Array(values.length + 1)
  for (let index = 0; index < values.length; index++) prefix[index + 1] = prefix[index] + values[index]
  return values.map((_, index) => {
    const start = Math.max(0, index - radius)
    const end = Math.min(values.length, index + radius + 1)
    return (prefix[end] - prefix[start]) / (end - start)
  })
}

function follow(values: Float32Array, attackMs: number, releaseMs: number): Float32Array {
  let current = 0
  return values.map(value => (current = followEnergy(current, value, MOTION_STEP_MS, attackMs, releaseMs)))
}

/** Repetition period of the drum pattern, and how strictly the track keeps it. */
export function findPulse(hits: BounceHit[], durationMs: number): { periodMs: number, confidence: number } {
  const binMs = 10
  const train = new Float32Array(Math.ceil(durationMs / binMs) + 4)
  for (const { timeMs, band, strength } of hits) {
    const center = Math.round(timeMs / binMs)
    const weight = strength * (band === 2 ? 0.4 : 1)
    // A little width tolerates rounding and a drummer who breathes.
    for (const [offset, share] of [[-1, 0.6], [0, 1], [1, 0.6]] as const) {
      if (center + offset >= 0 && center + offset < train.length) train[center + offset] += weight * share
    }
  }
  const mean = train.reduce((sum, value) => sum + value, 0) / train.length
  const centered = train.map(value => value - mean)
  const maxLag = Math.min(Math.floor(train.length / 2), 480)
  const power = centered.reduce((sum, value) => sum + value * value, 0)
  if (power <= 0) return { periodMs: 0, confidence: 0 }
  const correlation = new Float32Array(maxLag + 2)
  for (let lag = 24; lag <= maxLag; lag++) {
    let sum = 0
    for (let index = lag; index < centered.length; index++) sum += centered[index] * centered[index - lag]
    correlation[lag] = sum / power * (centered.length / (centered.length - lag))
  }
  let best = { lag: 0, score: 0 }
  for (let lag = 30; lag * 4 <= maxLag; lag++) {
    // One beat alone can be a coincidence. Two and four must agree.
    const near = (multiple: number) => Math.max(...correlation.subarray(lag * multiple - multiple + 1, lag * multiple + multiple))
    const score = (near(1) + near(2) + near(4)) / 3
    if (score > best.score) best = { lag, score }
  }
  return { periodMs: best.lag * binMs, confidence: clamp((best.score - 0.08) / 0.3) }
}

/** Favor hits that repeat with the groove over one-off noise between beats. */
function emphasizeGroove(hits: BounceHit[], durationMs: number, { periodMs, confidence }: ReturnType<typeof findPulse>): BounceHit[] {
  if (confidence === 0) return hits
  const bands = Math.max(0, ...hits.map(hit => hit.band)) + 1
  const grid = Array.from({ length: bands }, () => new Float32Array(Math.ceil(durationMs / MOTION_STEP_MS) + 1))
  for (const hit of hits) {
    const center = Math.round(hit.timeMs / MOTION_STEP_MS)
    for (let index = Math.max(0, center - 3); index <= Math.min(grid[0].length - 1, center + 3); index++) {
      grid[hit.band][index] = Math.max(grid[hit.band][index], hit.strength)
    }
  }
  return hits.map((hit) => {
    let support = 0
    for (const beats of [-4, -2, -1, 1, 2, 4]) {
      const index = Math.round((hit.timeMs + beats * periodMs) / MOTION_STEP_MS)
      support += Math.min(1, (grid[hit.band][index] ?? 0) / hit.strength)
    }
    const emphasis = mix(0.45, 1.25, clamp(support / 4))
    return { ...hit, strength: Math.min(1, hit.strength * mix(1, emphasis, confidence)) }
  })
}

/** Keep one leading hit per crowded moment. Equal rolls still read as rolls. */
function thin(hits: BounceHit[], windowMs = CROWD_WINDOW_MS): BounceHit[] {
  return hits.filter((hit, index) => {
    for (const direction of [-1, 1]) {
      for (let other = index + direction; hits[other]; other += direction) {
        const distance = Math.abs(hits[other].timeMs - hit.timeMs)
        if (distance > windowMs) break
        if (hits[other].strength * (1 - 0.35 * distance / windowMs) > hit.strength) return false
      }
    }
    return true
  })
}

interface PulseShape {
  releaseMs: number
  /** Radians per release constant. Higher values swing further past rest. */
  recoil: number
  windupMs?: number
}

function addPulse(lane: Float32Array, timeMs: number, amount: number, { releaseMs, recoil, windupMs = 0 }: PulseShape) {
  const lead = PULSE_LEAD_MS + windupMs
  const start = Math.max(0, Math.ceil((timeMs - lead) / MOTION_STEP_MS))
  const end = Math.min(lane.length, Math.ceil((timeMs + PULSE_PEAK_MS + releaseMs * 6) / MOTION_STEP_MS))
  for (let index = start; index < end; index++) {
    const elapsed = index * MOTION_STEP_MS - timeMs
    let value: number
    if (elapsed < -PULSE_LEAD_MS) {
      value = -0.14 * Math.sin(Math.PI * (elapsed + lead) / windupMs)
    }
    else if (elapsed < PULSE_PEAK_MS) {
      value = 0.5 - 0.5 * Math.cos(Math.PI * (elapsed + PULSE_LEAD_MS) / (PULSE_LEAD_MS + PULSE_PEAK_MS))
    }
    else {
      const decay = (elapsed - PULSE_PEAK_MS) / releaseMs
      value = Math.exp(-decay) * Math.cos(decay * recoil)
    }
    lane[index] += value * amount
  }
}

/** Leave ordinary hits alone and round off only what would overshoot. */
function softLimit(value: number): number {
  const size = Math.abs(value)
  return size <= 0.8 ? value : Math.sign(value) * (0.8 + 0.2 * Math.tanh((size - 0.8) / 0.2))
}

function sectionIntensity(loudness: Float32Array): Float32Array {
  const level = smooth(loudness, 500)
  const audible = level.filter(value => value > 0.04)
  if (audible.length === 0) return level
  const high = percentile(audible, 0.85)
  // Modern masters separate a verse from a drop by very little, so stretch the
  // track's own range. Without one, stay near full strength throughout.
  const spread = high - percentile(audible, 0.2)
  const range = Math.max(spread, 0.06)
  const contrast = clamp(spread / 0.08)
  return level.map((value) => {
    const section = mix(0.8, clamp((value - high + range) / range), contrast)
    return (0.42 + 0.58 * section ** 1.4) * clamp(value / high * 1.6) ** 2
  })
}

function localActivity(hits: BounceHit[], length: number, radiusMs: number): Float32Array {
  const train = new Float32Array(length)
  for (const hit of hits) {
    const index = Math.round(hit.timeMs / MOTION_STEP_MS)
    if (index < length) train[index] += hit.strength
  }
  // Strength-weighted hits per second.
  return smooth(train, radiusMs).map(value => value * 1000 / MOTION_STEP_MS)
}

export function choreograph(profile: BounceProfile): Choreography {
  const length = Math.ceil(profile.durationMs / MOTION_STEP_MS) + 1
  const lane = (source: Uint8Array) => Float32Array.from({ length }, (_, index) => (
    sampleProfileLane(source, index * MOTION_STEP_MS / 1000, profile.frameMs)
  ))
  const intensity = sectionIntensity(lane(profile.loudness))
  const drums = profile.hits.filter(hit => hit.band < DRUM_BANDS)
  const pulse = findPulse(drums, profile.durationMs)
  const hits = emphasizeGroove(drums, profile.durationMs, pulse)
  const byBand = Array.from({ length: DRUM_BANDS }, (_, band) => hits.filter(hit => hit.band === band))
  const activity = byBand.map(list => localActivity(list, length, 1800))
  const at = (curve: Float32Array, timeMs: number) => curve[Math.min(length - 1, Math.round(timeMs / MOTION_STEP_MS))]

  // Whoever carries the rhythm leads. Without kicks, plucks and then hats take over.
  const punch = (hit: BounceHit) => {
    const bass = clamp(at(activity[0], hit.timeMs) / 0.7)
    const mid = clamp(at(activity[1], hit.timeMs) / 0.7)
    if (hit.band === 0) return 1
    return hit.band === 1 ? mix(0.85, 0.42, bass) : mix(0.5, 0.1, Math.max(bass, mid))
  }
  const lift = (timeMs: number) => {
    // The first hits of a drop land harder than the ones that follow.
    const before = at(intensity, Math.max(0, timeMs - 1800))
    return 1 + 0.35 * clamp((at(intensity, timeMs + 500) - before) / 0.4)
  }

  const impact = new Float32Array(length)
  const leads = thin(hits.map(hit => ({ ...hit, strength: hit.strength * punch(hit) })))
  let previousMs = -Infinity
  for (const [index, hit] of leads.entries()) {
    const gap = (leads[index + 1]?.timeMs ?? Infinity) - hit.timeMs
    const amount = hit.strength ** 1.15 * at(intensity, hit.timeMs) * lift(hit.timeMs)
    addPulse(impact, hit.timeMs, amount, {
      releaseMs: clamp(gap * 0.36, 85, 230),
      recoil: 0.95,
      // Wind up only when there is room to see it.
      windupMs: hit.timeMs - previousMs > 420 && amount > 0.35 ? 130 : 0,
    })
    previousMs = hit.timeMs
  }

  const tilt = new Float32Array(length)
  const kicks = byBand[0].filter(hit => hit.strength > 0.25)
  let kick = 0
  let side = 1
  const accents = thin(byBand[1]).filter((hit) => {
    while (kicks[kick] && kicks[kick].timeMs < hit.timeMs - CHORD_WINDOW_MS) kick++
    const shared = kicks[kick] && kicks[kick].timeMs <= hit.timeMs + CHORD_WINDOW_MS
    // A kick's own click is not a snare.
    return hit.strength > 0.3 && (!shared || hit.strength > kicks[kick].strength * 1.2)
  })
  for (const [index, hit] of accents.entries()) {
    const gap = (accents[index + 1]?.timeMs ?? Infinity) - hit.timeMs
    addPulse(tilt, hit.timeMs, side * hit.strength * at(intensity, hit.timeMs), { releaseMs: clamp(gap * 0.36, 100, 260), recoil: 1.5 })
    side = -side
  }

  const levels = profile.zones.map(lane)
  const swell = smooth(levels[0].map((_, index) => (
    Math.max(levels[0][index], levels[1][index], levels[2][index] * 0.85, levels[3][index] * 0.85)
  )), 160)
  const slowSwell = smooth(swell, 2200)
  // Breathe where little else moves. Step back once the drums lead.
  const body = smooth(swell.map((value, index) => {
    const calm = 1 - clamp((activity[0][index] + 0.7 * activity[1][index]) / 1.6)
    const breath = clamp(0.5 + (value - slowSwell[index]) * 3) * Math.min(1, value * 1.5)
    return mix(0.3 * value * intensity[index], breath, calm)
  }), 120)

  const zoneHits = emphasizeGroove(profile.hits.filter(hit => hit.band >= DRUM_BANDS), profile.durationMs, pulse)
  const glow: Float32Array[] = []
  const rise: Float32Array[] = []
  for (const [zone, level] of levels.entries()) {
    const sides = choreographZone(zone, zoneHits.filter(hit => hit.band === zone + DRUM_BANDS), level, intensity)
    glow.push(...sides.map(side => side.glow))
    rise.push(...sides.map(side => side.rise))
  }
  return { length, impact: impact.map(softLimit), tilt: tilt.map(softLimit), body, glow, rise }
}

/** Light a zone on its own hits, passing them between its left and right area. */
function choreographZone(zone: number, hits: BounceHit[], level: Float32Array, intensity: Float32Array) {
  const sides = [0, 1].map(() => ({ glow: new Float32Array(level.length), rise: new Float32Array(level.length) }))
  // Low zones move like weight, high ones like sparks.
  const list = thin(hits, 190 - zone * 25)
  let lead = zone % 2
  for (const [index, hit] of list.entries()) {
    const gap = (list[index + 1]?.timeMs ?? Infinity) - hit.timeMs
    for (const [side, curves] of sides.entries()) {
      const amount = hit.strength * (side === lead ? 1 : 0.38)
      addPulse(curves.glow, hit.timeMs, amount, { releaseMs: clamp(gap * 0.5, 100, 400 - zone * 55), recoil: 0 })
      addPulse(curves.rise, hit.timeMs, amount, { releaseMs: clamp(gap * 0.6, 130, 480 - zone * 60), recoil: 1.35 })
    }
    lead = 1 - lead
  }
  // A held note keeps its zone alight and breathing, under the hits.
  const bed = follow(level, 120, 480)
  const reference = smooth(level, 2500)
  for (const { glow, rise } of sides) {
    for (let index = 0; index < level.length; index++) {
      const gain = (0.66 + 0.34 * intensity[index]) * clamp(intensity[index] * 4)
      const breath = clamp(0.5 + (bed[index] - reference[index]) * 2)
      glow[index] = softLimit((glow[index] * 0.82 + bed[index] * (0.08 + 0.2 * breath)) * gain)
      rise[index] = softLimit((rise[index] + bed[index] * breath * 0.22) * gain)
    }
  }
  return sides
}

/** Movement for a track that is still being analyzed: a slow tide climbing the
 * zones, one side half a cycle behind the other, and artwork adrift on it. It
 * keeps its own time, so it never passes for the beat.
 */
export function waitingMotion(seconds: number): MotionFrame {
  const turn = 2 * Math.PI * seconds / 3.6
  // Narrow crests with calm water between them.
  const crest = (phase: number) => (0.5 + 0.5 * Math.cos(phase)) ** 3
  const areas = Array.from({ length: AREA_COUNT }, (_, area) => turn - (area >> 1) * 0.95 - (area % 2) * Math.PI)
  return {
    impact: 0,
    tilt: 0.55 * Math.sin(turn / 2),
    body: 0.5 - 0.5 * Math.cos(turn),
    glow: areas.map(phase => 0.06 + 0.56 * crest(phase)),
    // Travel leads the light a little, like a swell before it breaks.
    rise: areas.map(phase => 0.6 * crest(phase + 0.35)),
  }
}

export function sampleMotion(motion: Choreography, seconds: number): MotionFrame {
  const position = Math.max(0, seconds * 1000 / MOTION_STEP_MS)
  const left = Math.floor(position)
  const at = (curve: Float32Array) => (
    left + 1 < motion.length ? mix(curve[left], curve[left + 1], position - left) : 0
  )
  return {
    impact: at(motion.impact),
    tilt: at(motion.tilt),
    body: at(motion.body),
    glow: motion.glow.map(at),
    rise: motion.rise.map(at),
  }
}
