import React, { useState } from 'react'

interface PosterArtProps {
  title: string
  subtitle?: string | null
  year?: string | null
  posterUrl?: string | null
  accentColor?: string
  showOverlayText?: boolean
}

const PALETTES: [string, string][] = [
  ['#7C84EC', '#232852'],
  ['#38BDF8', '#152F4B'],
  ['#34D399', '#12392F'],
  ['#F59E0B', '#422911'],
  ['#FB7185', '#441A2B'],
  ['#A78BFA', '#2E2252'],
]

function pickPalette(title: string): [string, string] {
  let hash = 0
  for (let i = 0; i < title.length; i++) {
    hash = (hash * 31 + title.charCodeAt(i)) | 0
  }
  return PALETTES[Math.abs(hash) % PALETTES.length]
}

export function PosterArt({
  title,
  subtitle,
  year,
  posterUrl,
  accentColor,
  showOverlayText = true,
}: PosterArtProps) {
  const [imgError, setImgError] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [primary, secondary] = pickPalette(title)
  const color = accentColor ?? primary
  const gradId = `grad-${title.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'poster'}`
  const hasRealImage = Boolean(posterUrl && !imgError)
  const initial = title.trim().charAt(0).toUpperCase() || 'M'

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#101218]">
      {/* Luminous atmospheric fallback plate */}
      <svg
        viewBox="0 0 300 450"
        preserveAspectRatio="xMidYMid slice"
        className={`w-full h-full object-cover transition-all duration-500 ease-out group-hover:scale-105 ${
          hasRealImage && loaded ? 'opacity-0' : 'opacity-100'
        }`}
      >
        <defs>
          <linearGradient id={`${gradId}-bg`} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor={secondary} stopOpacity="0.95" />
            <stop offset="65%" stopColor="#12141B" stopOpacity="1" />
            <stop offset="100%" stopColor="#090A0D" stopOpacity="1" />
          </linearGradient>
          <radialGradient id={gradId} cx="50%" cy="28%" r="68%">
            <stop offset="0%" stopColor={color} stopOpacity="0.55" />
            <stop offset="50%" stopColor={color} stopOpacity="0.18" />
            <stop offset="100%" stopColor="#090A0D" stopOpacity="0" />
          </radialGradient>
        </defs>

        <rect width="300" height="450" fill={`url(#${gradId}-bg)`} />
        <rect width="300" height="450" fill={`url(#${gradId})`} />

        {/* Crisp luminous cinema emblem */}
        <circle cx="150" cy="170" r="68" fill={color} fillOpacity="0.08" stroke={color} strokeOpacity="0.35" strokeWidth="1.2" />
        <circle cx="150" cy="170" r="46" fill="none" stroke="#FFFFFF" strokeOpacity="0.16" strokeWidth="0.9" />
        <text
          x="150"
          y="184"
          textAnchor="middle"
          fill="#FFFFFF"
          fillOpacity="0.72"
          fontSize="40"
          fontWeight="600"
          fontFamily="Inter, sans-serif"
        >
          {initial}
        </text>
      </svg>

      {/* Glass shimmer sweep while real cover image is loading */}
      {hasRealImage && !loaded && (
        <div className="pointer-events-none absolute inset-0 poster-shimmer" />
      )}

      {/* Real MovieBox Cover Artwork */}
      {hasRealImage && (
        <img
          src={posterUrl!}
          alt={title}
          loading="lazy"
          referrerPolicy="no-referrer"
          onLoad={() => setLoaded(true)}
          onError={() => setImgError(true)}
          className={`absolute inset-0 w-full h-full object-cover transition-all duration-500 ease-out group-hover:scale-105 ${
            loaded ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}

      {/* Bottom-up readability vignette */}
      <div className="absolute inset-0 bg-gradient-to-t from-[#08090A] via-[#08090A]/30 to-transparent" />

      {showOverlayText && (
        <div className="absolute inset-x-0 bottom-0 p-3.5 flex flex-col justify-end">
          {subtitle && (
            <p className="text-[10px] font-mono uppercase tracking-[0.16em] text-zinc-300/90 mb-0.5 truncate">
              {subtitle}
            </p>
          )}
          <h3 className="text-sm font-semibold text-white leading-snug tracking-tight line-clamp-2">
            {title}
          </h3>
          {year && <p className="text-[11px] font-mono text-zinc-400 mt-0.5">{year}</p>}
        </div>
      )}
    </div>
  )
}
