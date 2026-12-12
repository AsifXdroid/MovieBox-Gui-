import { motion } from 'framer-motion'
import { Play } from 'lucide-react'
import type { CatalogItem } from '../api/moviebox'
import { PosterArt } from './PosterArt'

const SPRING_SOFT = { type: 'spring' as const, stiffness: 360, damping: 32, mass: 0.85 }

interface DiscoveryRowProps {
  title: string
  items: CatalogItem[]
  onOpen: (item: CatalogItem) => void
  onSeeAll: () => void
}

/**
 * Horizontal discovery row on Home (below Continue Watching). The title is
 * the honest source label — e.g. "Featured on MovieBox" — never "Trending"
 * or "Popular": only MovieBox tab '2' is verified in code and the live
 * tab-operating API is region-blocked from this machine, so no distinct
 * trending/popular tab exists to back those labels.
 */
export function DiscoveryRow({ title, items, onOpen, onSeeAll }: DiscoveryRowProps) {
  if (items.length === 0) return null

  return (
    <div className="w-full">
      <div className="flex items-center justify-between px-1 mb-3">
        <h2 className="text-sm font-medium tracking-tight text-white">{title}</h2>
        <button
          onClick={onSeeAll}
          className="text-xs text-[#8A8F98] hover:text-white transition-colors"
        >
          See all →
        </button>
      </div>

      <div className="scroll-row flex gap-3 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {items.map((item, idx) => (
          <motion.button
            key={`${item.id.provider}-${item.id.value}`}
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
                subtitle={item.media_type}
                year={item.year}
                posterUrl={item.poster_url}
              />

              <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 scale-75 group-hover:scale-100 transition-[transform,opacity] duration-300 w-11 h-11 rounded-full bg-white text-[#08090A] flex items-center justify-center shadow-2xl pointer-events-none">
                <Play className="w-4 h-4 fill-current ml-0.5" />
              </div>
            </div>

            <p className="text-xs font-medium text-white truncate mt-2 px-0.5">{item.title}</p>
            <p className="font-mono text-[11px] text-[#8A8F98] mt-0.5 px-0.5 truncate">
              {item.media_type}
              {item.year ? ` · ${item.year}` : ''}
            </p>
          </motion.button>
        ))}
      </div>
    </div>
  )
}
