import { describe, expect, it } from 'vitest'
import { artworkColorRange, completeArtworkPalette, findArtworkHues, zoneColors } from './use-image-palette'

describe('completeArtworkPalette', () => {
  it('uses three extracted artwork colors without changing them', () => {
    expect(completeArtworkPalette([
      [220, 40, 80],
      [40, 180, 100],
      [30, 80, 210],
    ])).toEqual([
      [220, 40, 80],
      [40, 180, 100],
      [30, 80, 210],
    ])
  })

  it('fills a two-color palette using only a blend of artwork colors', () => {
    expect(completeArtworkPalette([
      [200, 40, 20],
      [20, 80, 180],
    ])).toEqual([
      [200, 40, 20],
      [20, 80, 180],
      [110, 60, 100],
    ])
  })

  it('derives tonal variations for a single artwork color', () => {
    const palette = completeArtworkPalette([[32, 64, 96]])

    expect(palette).toHaveLength(3)
    expect(palette[0]).toEqual([32, 64, 96])
    expect(palette).not.toContainEqual([7, 89, 133])
  })

  it('leaves an empty extraction empty so the neutral fallback can be used', () => {
    expect(completeArtworkPalette([])).toEqual([])
  })
})

describe('artworkColorRange', () => {
  it('keeps a hue and calms it for the ambient gradient', () => {
    expect(artworkColorRange('#c02040').rest).toBe('hsl(348.0 32.1% 28.5%)')
    expect(artworkColorRange('#808080').rest).toMatch(/ 0\.0% /)
  })
})

describe('findArtworkHues', () => {
  const cover = (...areas: [color: number[], share: number][]) => Uint8ClampedArray.from(
    areas.flatMap(([color, share]) => Array.from({ length: Math.round(2304 * share) }, () => [...color, 255]).flat()),
  )

  it('finds a small vivid detail behind dominant grays', () => {
    expect(findArtworkHues(cover([[128, 128, 128], 0.9], [[96, 104, 163], 0.1]))).toEqual(['#6068a3'])
  })

  it('keeps up to five distinct hues, strongest first', () => {
    const hues = findArtworkHues(cover(
      [[220, 30, 30], 0.3], [[220, 50, 30], 0.1], [[30, 200, 60], 0.2], [[40, 60, 210], 0.15],
      [[210, 200, 40], 0.1], [[200, 40, 200], 0.08], [[30, 190, 200], 0.07],
    ))
    expect(hues).toHaveLength(5)
    expect(hues[0]).toBe('#dc231e')
  })

  it('keeps the tint of a near-black cover and ignores neutral ones', () => {
    expect(findArtworkHues(cover([[4, 6, 12], 1]))).toEqual(['#04060c'])
    expect(findArtworkHues(cover([[0, 0, 0], 0.5], [[200, 204, 196], 0.5]))).toEqual([])
    expect(findArtworkHues(cover([[0, 0, 0], 0.998], [[0, 20, 30], 0.002]))).toEqual([])
  })
})

describe('zoneColors', () => {
  const hue = ([red, green, blue]: number[]) => {
    const max = Math.max(red, green, blue)
    const delta = max - Math.min(red, green, blue)
    const sector = max === red ? (green - blue) / delta : max === green ? (blue - red) / delta + 2 : (red - green) / delta + 4
    return (sector * 60 + 360) % 360
  }

  it('gives every zone its own color, near the only hue of the cover', () => {
    const zones = zoneColors(['#c02020'])!
    const turns = zones.map(zone => (hue(zone.peak) + 180) % 360 - 180)
    expect(zones).toHaveLength(5)
    expect(new Set(turns.map(Math.round)).size).toBe(5)
    expect(Math.max(...turns.map(Math.abs))).toBeLessThanOrEqual(30)
  })

  it('orders the zones around the color wheel, and deepens them on a hit', () => {
    const zones = zoneColors(['#20c040', '#c02020', '#2040c0', '#c0c020', '#20c0c0'])!
    const steps = zones.slice(1).map((zone, index) => (hue(zone.active) - hue(zones[index].active) + 360) % 360)
    expect(steps.reduce((sum, step) => sum + step, 0)).toBeLessThan(360)
    for (const { active, peak } of zones) {
      expect(Math.max(...peak) - Math.min(...peak)).toBeGreaterThan(Math.max(...active) - Math.min(...active))
    }
  })

  it('leaves a neutral cover without colors', () => {
    expect(zoneColors([])).toBeNull()
  })
})
