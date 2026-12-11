import { motion } from 'framer-motion'
import { Play } from 'lucide-react'
import type { UiHistoryItem } from '../api/moviebox'
import { PosterArt } from './PosterArt'

const SPRING_SOFT = { type: 'spring' as const, stiffness: 360, damping: 32, mass: 0.85 }

interface ContinueWatchingRowProps {
  items: UiHistoryItem[]
  onOpen: (item: UiHistoryItem) => void
  onSeeAll: () => void
}

/** Short remaining-time label, mirroring history.rs `formatted_remaining`. */
function formatRemaining(item: UiHistoryItem): string | null {
  if (item.duration_seconds == null || item.duration_seconds <= item.progress_seconds) {
    return null
  }
  const remaining = item.duration_seconds - item.progress_seconds
  if (remaining < 60) return '< 1m left'
  if (remaining < 3600) return `${Math.floor(remaining / 60)}m left`
  const h = Math.floor(remaining / 3600)
  const m = Math.floor((remaining % 3600) / 60)
  return m === 0 ? `${h}h left` : `${h}h ${m}m left`
}

export function ContinueWatchingRow({ items, onOpen, onSeeAll }: ContinueWatchingRowProps) {
  if (items.length === 0) return null

  return (
    <div className="w-full">
      <div className="flex items-center justify-between px-1 mb-3">
        <h2 className="text-sm font-medium tracking-tight text-white">Continue Watching</h2>
        <button
          onClick={onSeeAll}
          className="text-xs text-[#8A8F98] hover:text-white transition-colors"
        >
          See all →
        </button>
      </div>

      <div className="scroll-row flex gap-3 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {items.map((item, idx) => {
          const remaining = formatRemaining(item)
          return (
            <motion.button
              key={`${item.provider}:${item.subject_id}:${item.season}:${item.episode}`}
              initial={{ opacity: 0, y: 14, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={{ ...SPRING_SOFT, delay: Math.min(idx, 10) * 0.03 }}
              whileHover={{ y: -5, scale: 1.02 }}
              whileTap={{ scale: 0.98 }}
              onClick={() => onOpen(item)}
              className="group row-card w-32 sm:w-36 shrink-0 text-left"
            >
              <div className="poster-specular-frame relative aspect-[2/3] rounded-[18px] overflow-hidden shadow-2xl">
                <PosterArt
                  title={item.title}
                  subtitle={item.stype === 2 ? 'series' : 'movie'}
                  year={item.release_year || null}
                  posterUrl={item.cover_url}
                />

                {/* Track 2: no backdrop-blur on a scrolling card — a
                    semi-opaque solid badge instead; blur here would be
                    re-rasterized every frame while the row scrolls. */}
                {item.stype === 2 && item.season > 0 && (
                  <span className="absolute top-2.5 left-2.5 font-mono text-[10px] px-2 py-0.5 rounded-full bg-black/70 text-zinc-200 border border-white/[0.1] pointer-events-none">
                    S{String(item.season).padStart(2, '0')}E
                    {String(item.episode).padStart(2, '0')}
                  </span>
                )}

                <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 scale-75 group-hover:scale-100 transition-[transform,opacity] duration-300 w-11 h-11 rounded-full bg-white text-[#08090A] flex items-center justify-center shadow-2xl pointer-events-none">
                  <Play className="w-4 h-4 fill-current ml-0.5" />
                </div>

                <div className="absolute bottom-0 inset-x-0 h-1 bg-black/60 pointer-events-none">
                  <div
                    className="h-full bg-white rounded-full"
                    style={{ width: `${Math.max(0, Math.min(100, item.percent))}%` }}
                  />
                </div>
              </div>

              <p className="text-xs font-medium text-white truncate mt-2 px-0.5">{item.title}</p>
              <p className="font-mono text-[11px] text-[#8A8F98] mt-0.5 px-0.5 truncate">
                {item.formatted_progress}
                {remaining ? ` · ${remaining}` : ''}
              </p>
            </motion.button>
          )
        })}
      </div>
    </div>
  )
}
