export const BOUNCE_SETTINGS_KEY = 'soundgrammy-fullscreen-bounce-v1'

export interface BounceSettings {
  enabled: boolean
}

export const DEFAULT_BOUNCE_SETTINGS: BounceSettings = { enabled: false }

export interface BounceHit {
  timeMs: number
  /** 0–2 drive the artwork: kick, body, hats. 3–7 light the color zones. */
  band: number
  strength: number
}

export interface BounceProfile {
  frameMs: number
  durationMs: number
  loudness: Uint8Array
  hits: BounceHit[]
  /** Level of each color zone: sub, bass, low mids, high mids, air. */
  zones: Uint8Array[]
}

export function parseBounceSettings(raw: string | null): BounceSettings {
  if (!raw) return { ...DEFAULT_BOUNCE_SETTINGS }
  try {
    const value = JSON.parse(raw) as Partial<BounceSettings> | null
    // Keep the existing enabled preference; retire legacy manual tuning.
    return { enabled: typeof value?.enabled === 'boolean' ? value.enabled : DEFAULT_BOUNCE_SETTINGS.enabled }
  }
  catch {
    return { ...DEFAULT_BOUNCE_SETTINGS }
  }
}

export function loadBounceSettings(): BounceSettings {
  if (typeof window === 'undefined') return { ...DEFAULT_BOUNCE_SETTINGS }
  return parseBounceSettings(window.localStorage.getItem(BOUNCE_SETTINGS_KEY))
}

export function saveBounceSettings(settings: BounceSettings) {
  if (typeof window === 'undefined') return
  window.localStorage.setItem(BOUNCE_SETTINGS_KEY, JSON.stringify(settings))
}

export function decodeProfileLane(encoded: string): Uint8Array {
  const decoded = globalThis.atob(encoded)
  return Uint8Array.from(decoded, character => character.charCodeAt(0))
}

const HIT_RECORD_BYTES = 6
/** Three drum bands, then five color zones. */
export const HIT_BANDS = 8

/** Little-endian records written by the Rust analyzer: time in ms, band, strength. */
export function decodeHits(encoded: string): BounceHit[] {
  const bytes = decodeProfileLane(encoded)
  const view = new DataView(bytes.buffer)
  const hits: BounceHit[] = []
  for (let offset = 0; offset + HIT_RECORD_BYTES <= bytes.length; offset += HIT_RECORD_BYTES) {
    const band = bytes[offset + 4]
    const strength = bytes[offset + 5] / 255
    if (band < HIT_BANDS && strength > 0) hits.push({ timeMs: view.getUint32(offset, true), band, strength })
  }
  return hits
}

export function sampleProfileLane(lane: Uint8Array, timeSeconds: number, frameMs: number): number {
  if (lane.length === 0 || frameMs <= 0 || !Number.isFinite(timeSeconds)) return 0
  const position = Math.max(0, timeSeconds * 1000 / frameMs)
  if (position >= lane.length) return 0
  const left = Math.floor(position)
  const right = Math.min(lane.length - 1, left + 1)
  const mix = position - left
  return ((lane[left] ?? 0) * (1 - mix) + (lane[right] ?? 0) * mix) / 255
}

export function followEnergy(current: number, target: number, elapsedMs: number, attackMs: number, releaseMs: number): number {
  const timing = target > current ? attackMs : releaseMs
  return current + (target - current) * (1 - Math.exp(-Math.max(0, elapsedMs) / timing))
}

/** Advance steadily and ease toward the reported position. Reports arrive in
 * uneven steps and can only be late, so catch up faster than falling back.
 */
export function steerClock(clock: number, reported: number, elapsedMs: number): number {
  const next = clock + elapsedMs / 1000
  const error = reported - next
  if (Math.abs(error) > 0.25) return reported
  return next + error * (1 - Math.exp(-elapsedMs / (error > 0 ? 180 : 700)))
}
