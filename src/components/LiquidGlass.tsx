import React, { useEffect, useId, useRef, useState } from 'react'
import { generateGlassDisplacementMap } from '../utils/glassSdf'

interface LiquidGlassProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode
  radius?: number
  bezelWidth?: number
  refractionScale?: number
  refract?: boolean
  interactive?: boolean
}

let cachedSupportsUrlBackdrop: boolean | null = null
function supportsUrlBackdropFilter(): boolean {
  if (cachedSupportsUrlBackdrop !== null) return cachedSupportsUrlBackdrop
  if (typeof CSS === 'undefined' || !CSS.supports) {
    cachedSupportsUrlBackdrop = false
    return false
  }
  // Chromium supports SVG url(#id) inside backdrop-filter; WebKit/Firefox do not
  const isChromium =
    typeof navigator !== 'undefined' && /Chrome|Chromium|Edg\//.test(navigator.userAgent)
  cachedSupportsUrlBackdrop =
    isChromium && CSS.supports('backdrop-filter', 'url(#x) blur(10px)')
  return cachedSupportsUrlBackdrop
}

/**
 * Optical Apple Liquid Glass container inspired by Aave Labs & LiquidGlassDesign:
 * - Per-element convex bezel SDF displacement map (zero corner tearing)
 * - Subtle chromatic edge dispersion on Chromium engines with clean blur fallback
 * - Multi-layer directional specular rim + inner bevel highlight + pointer sheen
 */
export function LiquidGlass({
  children,
  className = '',
  radius = 22,
  bezelWidth = 16,
  refractionScale = 18,
  refract = true,
  interactive = true,
  style,
  onMouseMove,
  ...rest
}: LiquidGlassProps) {
  const ref = useRef<HTMLDivElement>(null)
  const rawId = useId()
  const filterId = `lg-refract-${rawId.replace(/:/g, '')}`
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [mapUrl, setMapUrl] = useState<string>('')

  useEffect(() => {
    const el = ref.current
    if (!el || !refract) return

    const update = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.round(rect.width)
      const h = Math.round(rect.height)
      if (w > 10 && h > 10) {
        setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
      }
    }

    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [refract])

  useEffect(() => {
    if (!refract || !supportsUrlBackdropFilter() || size.w === 0 || size.h === 0) return
    const url = generateGlassDisplacementMap(size.w, size.h, radius, bezelWidth)
    setMapUrl(url)
  }, [refract, size.w, size.h, radius, bezelWidth])

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (interactive && ref.current) {
      const rect = ref.current.getBoundingClientRect()
      ref.current.style.setProperty('--mx', `${e.clientX - rect.left}px`)
      ref.current.style.setProperty('--my', `${e.clientY - rect.top}px`)
    }
    onMouseMove?.(e)
  }

  const useSvgRefraction = refract && Boolean(mapUrl) && supportsUrlBackdropFilter()
  const backdropValue = useSvgRefraction
    ? `url(#${filterId}) blur(18px) saturate(185%) brightness(1.04)`
    : 'blur(20px) saturate(175%) brightness(1.04)'

  return (
    <div
      ref={ref}
      onMouseMove={handleMouseMove}
      style={{
        borderRadius: `${radius}px`,
        backdropFilter: backdropValue,
        WebkitBackdropFilter: 'blur(20px) saturate(175%) brightness(1.04)',
        ...style,
      }}
      className={`liquid-glass ${interactive ? 'glass-interactive group/glass' : ''} overflow-hidden ${className}`}
      {...rest}
    >
      {useSvgRefraction && (
        <svg
          width="0"
          height="0"
          className="absolute pointer-events-none"
          aria-hidden="true"
        >
          <defs>
            <filter
              id={filterId}
              x="0%"
              y="0%"
              width="100%"
              height="100%"
              colorInterpolationFilters="sRGB"
            >
              <feImage
                href={mapUrl}
                x="0"
                y="0"
                width={size.w}
                height={size.h}
                preserveAspectRatio="none"
                result="sdfMap"
              />
              {/* Subtle RGB Chromatic Dispersion across curved bezel */}
              <feDisplacementMap
                in="SourceGraphic"
                in2="sdfMap"
                scale={refractionScale}
                xChannelSelector="R"
                yChannelSelector="G"
                result="dispR"
              />
              <feColorMatrix
                in="dispR"
                type="matrix"
                values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0"
                result="onlyR"
              />
              <feDisplacementMap
                in="SourceGraphic"
                in2="sdfMap"
                scale={refractionScale * 0.88}
                xChannelSelector="R"
                yChannelSelector="G"
                result="dispG"
              />
              <feColorMatrix
                in="dispG"
                type="matrix"
                values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0"
                result="onlyG"
              />
              <feDisplacementMap
                in="SourceGraphic"
                in2="sdfMap"
                scale={refractionScale * 0.76}
                xChannelSelector="R"
                yChannelSelector="G"
                result="dispB"
              />
              <feColorMatrix
                in="dispB"
                type="matrix"
                values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0"
                result="onlyB"
              />
              <feBlend in="onlyR" in2="onlyG" mode="screen" result="rg" />
              <feBlend in="rg" in2="onlyB" mode="screen" />
            </filter>
          </defs>
        </svg>
      )}

      {interactive && (
        <div className="pointer-events-none absolute inset-0 opacity-0 group-hover/glass:opacity-100 transition-opacity duration-500 glass-interactive-glow z-[1]" />
      )}
      <div className="relative z-[3] h-full w-full">{children}</div>
    </div>
  )
}
