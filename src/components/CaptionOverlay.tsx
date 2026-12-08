import React from 'react'

export interface VttCue {
  start: number
  end: number
  text: string
}

function parseTimestamp(raw: string): number {
  const parts = raw.trim().split(':')
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + parseFloat(parts[2])
  }
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + parseFloat(parts[1])
  }
  return parseFloat(parts[0])
}

/** Parse WebVTT text into timed cues. Multi-line cue text is joined with '\n'. */
export function parseVtt(text: string): VttCue[] {
  const cues: VttCue[] = []
  const clean = text.replace(/^\uFEFF/, '')
  const blocks = clean.split(/\r?\n\r?\n/)
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).filter((l) => l.trim() !== '')
    if (lines.length === 0) continue
    let i = 0
    if (lines[0].startsWith('WEBVTT')) i++
    if (i >= lines.length) continue
    // A cue id line precedes the timing line when the timing line is not first.
    if (!lines[i].includes('-->')) {
      i++
      if (i >= lines.length) continue
    }
    const m = lines[i].match(
      /(\d+:\d{2}(?::\d{2})?\.\d{3})\s*-->\s*(\d+:\d{2}(?::\d{2})?\.\d{3})/,
    )
    if (!m) continue
    const cueText = lines
      .slice(i + 1)
      .join('\n')
      .replace(/<[^>]*>/g, '')
      .trim()
    if (!cueText) continue
    cues.push({ start: parseTimestamp(m[1]), end: parseTimestamp(m[2]), text: cueText })
  }
  return cues
}

export type CaptionTheme = 'default' | 'yellow' | 'large'

interface CaptionOverlayProps {
  cues: VttCue[]
  currentTime: number
  theme: CaptionTheme
  /** Font size as a percentage of the theme base size. */
  sizePercent: number
  enabled: boolean
}

/**
 * Centered bottom caption overlay. Transparent background, no black box,
 * no ::cue reliance — plain text with a black outline shadow so it stays
 * readable over any frame.
 */
export function CaptionOverlay({ cues, currentTime, theme, sizePercent, enabled }: CaptionOverlayProps) {
  if (!enabled) return null
  const active = cues.find((c) => currentTime >= c.start && currentTime < c.end)
  if (!active) return null

  const baseSize = theme === 'large' ? 26 : 20
  const fontSize = Math.round((baseSize * sizePercent) / 100)
  const color = theme === 'yellow' ? '#FFD60A' : '#FFFFFF'

  return (
    <div className="absolute inset-x-0 bottom-24 flex justify-center pointer-events-none px-6 z-20">
      <p
        className="text-center font-bold leading-snug max-w-[85%]"
        style={{
          color,
          fontSize,
          textShadow:
            '2px 0 0 #000, -2px 0 0 #000, 0 2px 0 #000, 0 -2px 0 #000, 1px 1px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 0 0 8px rgba(0,0,0,0.9)',
        }}
      >
        {active.text.split('\n').map((line, idx, arr) => (
          <React.Fragment key={idx}>
            {line}
            {idx < arr.length - 1 && <br />}
          </React.Fragment>
        ))}
      </p>
    </div>
  )
}
