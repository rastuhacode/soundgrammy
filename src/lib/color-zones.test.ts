import { describe, expect, it } from 'vitest'
import { AREA_COUNT, RESTING_ZONES, renderZones, ZONE_CANVAS, ZONE_COUNT, type ZoneColor } from './color-zones'

const { width, height } = ZONE_CANVAS
const COLORS: ZoneColor[] = [
  [200, 0, 0], [0, 200, 0], [0, 0, 200], [200, 200, 0], [0, 200, 200],
].map(color => ({ active: color as [number, number, number], peak: color as [number, number, number] }))

function render(glow: Record<number, number> = {}, rise: Record<number, number> = {}) {
  const color = new Uint8ClampedArray(width * height * 4)
  const light = new Uint8ClampedArray(width * height * 4)
  const fill = (values: Record<number, number>) => Array.from({ length: AREA_COUNT }, (_, area) => values[area] ?? 0)
  renderZones(color, light, ZONE_CANVAS, { glow: fill(glow), rise: fill(rise) }, COLORS)
  const at = (pixels: Uint8ClampedArray) => (x: number, y: number) => {
    const offset = (Math.floor(y * (height - 1)) * width + Math.floor(x * (width - 1))) * 4
    return [...pixels.subarray(offset, offset + 4)]
  }
  return { color: at(color), light: at(light) }
}

describe('renderZones', () => {
  it('stacks the zones by frequency, with a dim color of their own at rest', () => {
    const { color, light } = render()
    for (const [zone, y] of [1, 0.81, 0.54, 0.26, 0].entries()) {
      const [red, green, blue, alpha] = color(0.16, y)
      // Compare as light, the way the zones mix.
      const distances = COLORS.map(({ peak }) => Math.hypot(red ** 2 - peak[0] ** 2, green ** 2 - peak[1] ** 2, blue ** 2 - peak[2] ** 2))
      expect(distances.indexOf(Math.min(...distances))).toBe(zone)
      expect(alpha).toBeGreaterThan(10)
      expect(alpha).toBeLessThan(60)
      expect(light(0.16, y)[3]).toBe(0)
    }
    expect(RESTING_ZONES.glow).toHaveLength(ZONE_COUNT * 2)
  })

  it.each([
    ['at rest', {}],
    ['beside a hit', { 2: 1, 6: 1 }],
  ])('fades from zone to zone without a visible line %s', (_, glow) => {
    const { color } = render(glow)
    const column = Array.from({ length: height }, (_, row) => color(0.16, row / (height - 1)))
    const steps = column.slice(1).map((pixel, row) => Math.hypot(...[0, 1, 2].map(channel => pixel[channel] - column[row][channel])))
    expect(Math.max(...steps)).toBeLessThan(50)
  })

  it('brightens the side that was hit and leaves the other alone', () => {
    const { color, light } = render({ 4: 1 })
    expect(color(0.1, 0.54)[3]).toBeGreaterThan(color(0.9, 0.54)[3] * 3)
    expect(light(0.1, 0.54)[3]).toBeGreaterThan(50)
    expect(light(0.9, 0.54)[3]).toBe(0)
  })

  it('throws the bottom up and the top down', () => {
    const still = render({ 0: 1, 8: 1 })
    const thrown = render({ 0: 1, 8: 1 }, { 0: 1, 8: 1 })
    expect(thrown.light(0.33, 0.75)[3]).toBeGreaterThan(still.light(0.33, 0.75)[3] * 2)
    expect(thrown.light(0.31, 0.25)[3]).toBeGreaterThan(still.light(0.31, 0.25)[3] * 2)
  })
})
