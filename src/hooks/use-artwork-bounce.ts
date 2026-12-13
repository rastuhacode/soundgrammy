import { useEffect, useRef, useState, type RefObject } from 'react'
import { api } from '@/lib/api'
import { RESTING_ZONES, ZONE_COUNT, ZonePainter, type ZoneColor } from '@/lib/color-zones'
import { decodeHits, decodeProfileLane, followEnergy, steerClock } from '@/lib/bounce'
import { choreograph, sampleMotion, type Choreography } from '@/lib/bounce-choreography'
import { useFullscreenStore } from '@/stores/fullscreen-store'

const PUNCH_SCALE = 0.085
const BREATH_SCALE = 0.03
const LIFT_PERCENT = 1.6
const TILT_DEGREES = 1.1
const PROFILE_FADE_MS = 350
const SEEK_FADE_MS = 110
const PAUSE_FADE_MS = 280
/** A frame drawn now is seen about one refresh later. */
const DISPLAY_LEAD_SECONDS = 0.012

const AT_REST = 'translate3d(0, 0, 0) rotate(0deg) scale(1)'

interface ArtworkBounceOptions {
  trackId: number
  elementRef: RefObject<HTMLDivElement | null>
  zonesRef: RefObject<HTMLCanvasElement | null>
  zoneLightRef: RefObject<HTMLCanvasElement | null>
  /** One color per zone, lowest first. Keep the array stable between renders. */
  zoneColors: ZoneColor[]
  currentTime: number
  isActuallyPlaying: boolean
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => (
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ))

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReduced(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])

  return reduced
}

export function useArtworkBounce(options: ArtworkBounceOptions) {
  const { trackId, elementRef, zonesRef, zoneLightRef, zoneColors, currentTime, isActuallyPlaying } = options
  const timelineRef = useRef({ seconds: currentTime, observedAt: 0, revision: 0, playing: isActuallyPlaying })
  const painterRef = useRef<ZonePainter | null>(null)
  const drawingRef = useRef(false)
  const wakeRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    const previous = timelineRef.current
    const now = performance.now()
    const expected = previous.seconds + (previous.playing && previous.observedAt > 0 ? (now - previous.observedAt) / 1000 : 0)
    timelineRef.current = {
      seconds: currentTime,
      observedAt: now,
      revision: previous.revision + (Math.abs(currentTime - expected) > 0.5 ? 1 : 0),
      playing: isActuallyPlaying,
    }
    wakeRef.current?.()
  }, [currentTime, isActuallyPlaying, trackId])
  const enabled = useFullscreenStore(state => state.bounce.enabled)
  const reducedMotion = usePrefersReducedMotion()
  const [motionState, setMotionState] = useState<{ trackId: number, durationMs: number, motion: Choreography } | null>(null)
  const active = motionState?.trackId === trackId ? motionState : null

  useEffect(() => {
    if (!enabled || reducedMotion) return
    let current = true

    api.getTrackBounceProfile(trackId).then((response) => {
      if (!current || response.status !== 'ready') return
      if (!Number.isFinite(response.frameMs) || response.frameMs <= 0
        || !Number.isFinite(response.durationMs) || response.durationMs <= 0) return
      const loudness = decodeProfileLane(response.loudnessData)
      // Five lanes, two to a blob: sub and bass, low and high mids, then air.
      const zones = [response.bassData, response.midData, response.trebleData].flatMap((data) => {
        const lanes = decodeProfileLane(data)
        return Array.from({ length: Math.ceil(lanes.length / loudness.length) }, (_, index) => (
          lanes.subarray(index * loudness.length, (index + 1) * loudness.length)
        ))
      })
      if (loudness.length === 0 || zones.length !== ZONE_COUNT || zones.some(lane => lane.length !== loudness.length)) return
      const { algorithmVersion, frameMs, durationMs } = response
      const hits = decodeHits(response.hitData)
      setMotionState({
        trackId,
        durationMs,
        motion: choreograph({ algorithmVersion, frameMs, durationMs, loudness, hits, zones }),
      })
    }).catch(() => {
      // Analysis is optional. Keep the ambient palette, with no synthetic beats.
    })

    return () => {
      current = false
    }
  }, [enabled, reducedMotion, trackId])

  useEffect(() => {
    if (!zonesRef.current || !zoneLightRef.current) return
    painterRef.current ??= new ZonePainter(zonesRef.current, zoneLightRef.current)
    painterRef.current.setColors(zoneColors)
    // A running animation eases into the new colors by itself.
    if (!drawingRef.current) painterRef.current.paint(RESTING_ZONES)
  }, [zoneColors, zoneLightRef, zonesRef])

  useEffect(() => {
    const element = elementRef.current
    if (!element) return
    const rest = () => {
      element.style.transform = AT_REST
      drawingRef.current = false
    }
    const reset = () => {
      rest()
      painterRef.current?.paint(RESTING_ZONES, performance.now() / 1000)
      element.style.willChange = 'auto'
    }
    reset()
    if (!enabled || reducedMotion || !active) return

    const { motion, durationMs } = active
    let { revision, seconds: clock } = timelineRef.current
    let presence = 0
    let riseMs = PROFILE_FADE_MS
    let lastFrameAt = performance.now()
    let frameId: number | null = null
    element.style.willChange = 'transform'

    const render = (now: number) => {
      const timeline = timelineRef.current
      const elapsed = Math.min(50, Math.max(0, now - lastFrameAt))
      const stalled = now - lastFrameAt > 250
      lastFrameAt = now
      const reported = timeline.seconds + (timeline.playing ? Math.max(0, now - timeline.observedAt) / 1000 : 0)
      if (revision !== timeline.revision) {
        // Never let the previous position's pose cross a seek.
        revision = timeline.revision
        presence = 0
        riseMs = SEEK_FADE_MS
        clock = reported
      }
      else {
        clock = stalled ? reported : steerClock(clock, reported, timeline.playing ? elapsed : 0)
      }
      const playing = timeline.playing && clock < durationMs / 1000
      presence = followEnergy(presence, playing ? 1 : 0, elapsed, riseMs, PAUSE_FADE_MS)
      if (!playing && presence < 0.002) {
        // Nothing moves while paused, so stop drawing until playback resumes.
        presence = 0
        frameId = null
        riseMs = PROFILE_FADE_MS
        painterRef.current?.paint(RESTING_ZONES, now / 1000)
        rest()
        return
      }

      // Hold the end pose while fading, rather than cutting to silence.
      const { impact, tilt, body, glow, rise } = sampleMotion(motion, Math.min(clock + DISPLAY_LEAD_SECONDS, durationMs / 1000 - 0.05))
      const punch = impact * presence
      const scale = 1 + body * presence * BREATH_SCALE + punch * PUNCH_SCALE
      element.style.transform = `translate3d(0, ${(-punch * LIFT_PERCENT).toFixed(3)}%, 0) rotate(${(tilt * presence * TILT_DEGREES).toFixed(3)}deg) scale(${scale.toFixed(4)})`
      painterRef.current?.paint(
        { glow: glow.map(value => value * presence), rise: rise.map(value => value * presence) },
        now / 1000,
        elapsed,
      )
      frameId = document.hidden ? null : requestAnimationFrame(render)
    }

    const wake = () => {
      if (document.hidden || frameId !== null || !(timelineRef.current.playing || presence > 0)) return
      drawingRef.current = true
      frameId = requestAnimationFrame(render)
    }
    const onVisibilityChange = () => {
      if (document.hidden) {
        if (frameId !== null) cancelAnimationFrame(frameId)
        frameId = null
      }
      else {
        wake()
      }
    }

    wakeRef.current = wake
    document.addEventListener('visibilitychange', onVisibilityChange)
    wake()
    return () => {
      wakeRef.current = null
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (frameId !== null) cancelAnimationFrame(frameId)
      reset()
    }
  }, [elementRef, active, reducedMotion, enabled, trackId])
}
