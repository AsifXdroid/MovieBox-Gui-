import { useRef } from 'react'
import { Check } from 'lucide-react'
import type { UiHistoryItem } from '../api/moviebox'

interface HistoryItemRowProps {
  item: UiHistoryItem
  selectionMode: boolean
  selected: boolean
  onOpen: () => void
  onLongPress: () => void
  onToggleSelect: () => void
  showProgressBar?: boolean
  compact?: boolean
}

const LONG_PRESS_MS = 420

export function HistoryItemRow({
  item,
  selectionMode,
  selected,
  onOpen,
  onLongPress,
  onToggleSelect,
  showProgressBar = false,
  compact = false,
}: HistoryItemRowProps) {
  const timerRef = useRef<number | null>(null)
  const longPressedRef = useRef(false)
  const startPosRef = useRef<{ x: number; y: number } | null>(null)

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    longPressedRef.current = false
    startPosRef.current = { x: e.clientX, y: e.clientY }
    clearTimer()
    timerRef.current = window.setTimeout(() => {
      longPressedRef.current = true
      onLongPress()
    }, LONG_PRESS_MS)
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = startPosRef.current
    if (!start) return
    if (Math.abs(e.clientX - start.x) > 10 || Math.abs(e.clientY - start.y) > 10) {
      clearTimer()
    }
  }

  const handleClick = () => {
    if (longPressedRef.current) {
      longPressedRef.current = false
      return
    }
    if (selectionMode) {
      onToggleSelect()
    } else {
      onOpen()
    }
  }

  return (
    <div
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={clearTimer}
      onPointerCancel={clearTimer}
      onContextMenu={(e) => {
        e.preventDefault()
        if (!selectionMode) onLongPress()
      }}
      onClick={handleClick}
      className={`p-4 flex items-center justify-between cursor-pointer select-none transition-colors ${
        selected ? 'bg-white/[0.08]' : 'hover:bg-white/[0.04]'
      }`}
    >
      <div className="flex items-center gap-3 min-w-0 pr-3">
        {selectionMode && (
          <span
            className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 transition-colors ${
              selected
                ? 'bg-white border-white text-[#0B0E14]'
                : 'border-white/30 bg-white/[0.04] text-transparent'
            }`}
          >
            <Check className="w-3 h-3" strokeWidth={2.6} />
          </span>
        )}
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={`${compact ? 'text-xs' : 'text-sm'} font-medium text-white truncate`}>
              {item.title}
            </span>
            {item.stype === 2 && item.season > 0 && (
              <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.07] text-[#8A8F98] shrink-0">
                S{String(item.season).padStart(2, '0')}E
                {String(item.episode).padStart(2, '0')}
              </span>
            )}
          </div>
          <p className="font-mono text-[11px] text-[#8A8F98] mt-1">{item.formatted_progress}</p>
        </div>
      </div>

      <div className="flex items-center gap-3 shrink-0">
        {showProgressBar && (
          <div className="w-24 h-1 rounded-full bg-white/[0.08] overflow-hidden hidden sm:block">
            <div
              className="h-full bg-white rounded-full"
              style={{ width: `${Math.max(0, Math.min(100, item.percent))}%` }}
            />
          </div>
        )}
        {!selectionMode && <span className="text-xs text-[#8A8F98] font-mono">Open →</span>}
      </div>
    </div>
  )
}
