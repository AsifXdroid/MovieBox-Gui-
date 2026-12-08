export type MediaType = 'movie' | 'series' | 'anime' | 'live'

export interface StreamSource {
  id: string
  provider: string
  quality: '4K' | '1080p' | '720p' | '480p'
  codec: string
  size: string
  seeds?: number
}

export interface MediaItem {
  id: string
  title: string
  tagline: string
  year: number
  type: MediaType
  rating: string
  duration: string
  genres: string[]
  synopsis: string
  accentColor: string
  accentGradient: string
  progress?: { label: string; percent: number }
  epg?: { now: string; next: string; channel: string }
  sources: StreamSource[]
  subtitles: string[]
}

export const MOCK_MEDIA: MediaItem[] = [
  {
    id: 'dune-2',
    title: 'Dune: Part Two',
    tagline: 'Long live the fighters.',
    year: 2024,
    type: 'movie',
    rating: '8.6',
    duration: '2h 46m',
    genres: ['Sci-Fi', 'Adventure'],
    synopsis:
      'Paul Atreides unites with Chani and the Fremen while seeking revenge against the conspirators who destroyed his family.',
    accentColor: '#F59E0B',
    accentGradient: 'from-amber-500/30 via-orange-950/40 to-[#111216]',
    progress: { label: '1h 14m left', percent: 55 },
    sources: [
      { id: 's1', provider: 'Torrentio · RD+', quality: '4K', codec: 'HEVC · HDR10', size: '18.4 GB', seeds: 412 },
      { id: 's2', provider: 'MovieBox Native', quality: '1080p', codec: 'H.264', size: '3.2 GB' },
      { id: 's3', provider: 'SuperEmbed', quality: '720p', codec: 'H.264', size: '1.4 GB' },
    ],
    subtitles: ['English (CC)', 'Spanish', 'French', 'Japanese', 'Arabic'],
  },
  {
    id: 'severance',
    title: 'Severance',
    tagline: 'The work is mysterious and important.',
    year: 2022,
    type: 'series',
    rating: '8.7',
    duration: '2 Seasons',
    genres: ['Thriller', 'Sci-Fi'],
    synopsis:
      'Mark leads a team of office workers whose memories have been surgically divided between their work and personal lives.',
    accentColor: '#22D3EE',
    accentGradient: 'from-cyan-500/25 via-slate-900/50 to-[#111216]',
    progress: { label: 'S02E04 · 22m left', percent: 68 },
    sources: [
      { id: 's4', provider: 'Torrentio · RD+', quality: '4K', codec: 'HEVC · DV', size: '4.8 GB', seeds: 289 },
      { id: 's5', provider: 'MovieBox Native', quality: '1080p', codec: 'H.264', size: '1.6 GB' },
    ],
    subtitles: ['English', 'German', 'Portuguese'],
  },
  {
    id: 'frieren',
    title: 'Frieren: Beyond Journey’s End',
    tagline: 'The journey to understand humanity.',
    year: 2023,
    type: 'anime',
    rating: '9.1',
    duration: '28 Episodes',
    genres: ['Fantasy', 'Adventure'],
    synopsis:
      'After a ten-year quest to defeat the Demon King, the elven mage Frieren embarks on a new journey to understand humanity.',
    accentColor: '#34D399',
    accentGradient: 'from-emerald-500/25 via-teal-950/40 to-[#111216]',
    progress: { label: 'Ep 19 · 8m left', percent: 72 },
    sources: [
      { id: 's6', provider: 'Nyaa · SubsPlease', quality: '1080p', codec: 'HEVC · 10bit', size: '1.1 GB', seeds: 530 },
      { id: 's7', provider: 'AnimePahe', quality: '720p', codec: 'H.264', size: '420 MB' },
    ],
    subtitles: ['English (ASS)', 'Japanese', 'Spanish'],
  },
  {
    id: 'blade-runner-2049',
    title: 'Blade Runner 2049',
    tagline: 'More human than human.',
    year: 2017,
    type: 'movie',
    rating: '8.0',
    duration: '2h 44m',
    genres: ['Sci-Fi', 'Neo-Noir'],
    synopsis:
      'Young Blade Runner K’s discovery of a long-buried secret leads him to track down former Blade Runner Rick Deckard.',
    accentColor: '#FB7185',
    accentGradient: 'from-rose-500/30 via-indigo-950/40 to-[#111216]',
    sources: [
      { id: 's8', provider: 'Torrentio · RD+', quality: '4K', codec: 'HEVC · Atmos', size: '22.1 GB', seeds: 194 },
      { id: 's9', provider: 'MovieBox Native', quality: '1080p', codec: 'H.264', size: '2.9 GB' },
    ],
    subtitles: ['English', 'French', 'Korean'],
  },
  {
    id: 'shogun',
    title: 'Shōgun',
    tagline: 'An empire in the balance.',
    year: 2024,
    type: 'series',
    rating: '8.6',
    duration: '10 Episodes',
    genres: ['Drama', 'History'],
    synopsis:
      'In 1600s Japan, Lord Yoshii Toranaga fights for his life as his enemies on the Council of Regents unite against him.',
    accentColor: '#EF4444',
    accentGradient: 'from-red-500/25 via-stone-900/50 to-[#111216]',
    sources: [
      { id: 's10', provider: 'Torrentio · RD+', quality: '4K', codec: 'HEVC', size: '5.2 GB', seeds: 310 },
      { id: 's11', provider: 'MovieBox Native', quality: '1080p', codec: 'H.264', size: '1.8 GB' },
    ],
    subtitles: ['English (Forced)', 'English (Full)', 'Japanese'],
  },
  {
    id: 'andor',
    title: 'Andor',
    tagline: 'Rebellion begins with a spark.',
    year: 2022,
    type: 'series',
    rating: '8.4',
    duration: '24 Episodes',
    genres: ['Sci-Fi', 'Thriller'],
    synopsis:
      'In an era filled with danger, deception and intrigue, Cassian Andor embarks on a path that will turn him into a rebel hero.',
    accentColor: '#38BDF8',
    accentGradient: 'from-sky-500/25 via-zinc-900/50 to-[#111216]',
    sources: [
      { id: 's14', provider: 'Torrentio · RD+', quality: '4K', codec: 'HEVC · DV', size: '4.1 GB', seeds: 245 },
      { id: 's15', provider: 'MovieBox Native', quality: '1080p', codec: 'H.264', size: '1.5 GB' },
    ],
    subtitles: ['English (CC)', 'Spanish', 'French'],
  },
  {
    id: 'nhk-world',
    title: 'NHK World-Japan',
    tagline: 'Tokyo live international broadcast.',
    year: 2026,
    type: 'live',
    rating: 'LIVE',
    duration: 'EPG · News & Culture',
    genres: ['Live TV', 'M3U'],
    synopsis:
      'Live international broadcast from Tokyo featuring breaking news, documentaries, and cultural programming.',
    accentColor: '#38BDF8',
    accentGradient: 'from-sky-500/25 via-blue-950/40 to-[#111216]',
    epg: { channel: 'CH 01', now: 'NHK Newsline · Tokyo', next: 'Design Talks+ (14:00)' },
    sources: [
      { id: 's12', provider: 'IPTV · M3U8', quality: '1080p', codec: 'HLS', size: 'Live Stream' },
      { id: 's13', provider: 'IPTV · Backup', quality: '720p', codec: 'HLS', size: 'Live Stream' },
    ],
    subtitles: ['English (CC)'],
  },
  {
    id: 'france-24',
    title: 'France 24 English',
    tagline: 'International news 24/7.',
    year: 2026,
    type: 'live',
    rating: 'LIVE',
    duration: 'EPG · World News',
    genres: ['Live TV', 'M3U'],
    synopsis:
      'Continuous live coverage of world affairs, business, culture, and European perspectives from Paris.',
    accentColor: '#60A5FA',
    accentGradient: 'from-blue-500/25 via-slate-900/50 to-[#111216]',
    epg: { channel: 'CH 02', now: 'World Report · Paris', next: 'Tech 24 (14:15)' },
    sources: [
      { id: 's16', provider: 'IPTV · M3U8', quality: '1080p', codec: 'HLS', size: 'Live Stream' },
    ],
    subtitles: ['English (CC)'],
  },
]
