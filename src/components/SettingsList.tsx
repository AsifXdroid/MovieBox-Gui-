// Flat Material 3 settings rows (Track 1 Settings redesign, Dec 2026).
//
// Row grammar: label left, grey current value + chevron (drill-in) or a
// switch (boolean) right, no per-row dividers, full-row tap target
// (min 56px). Switches apply immediately — there is no Save button.
// These are module-level presentational components on purpose: defining
// them inside App would remount them on every App render and steal focus
// from controlled inputs (e.g. the debrid key field).
import React from 'react'
import { Check, ChevronLeft, ChevronRight } from 'lucide-react'

export function SettingsSwitch({
  checked,
  onToggle,
  label,
}: {
  checked: boolean
  onToggle: () => void
  label: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
      className={`w-11 h-6 rounded-full relative transition-colors shrink-0 ${
        checked ? 'bg-white' : 'bg-white/[0.15]'
      }`}
    >
      <span
        className={`absolute top-0.5 w-5 h-5 rounded-full bg-[#08090A] transition-all ${
          checked ? 'left-[22px]' : 'left-0.5'
        }`}
      />
    </button>
  )
}

export function SettingsRow({
  label,
  hint,
  value,
  onClick,
  chevron,
  right,
  disabled,
}: {
  label: string
  hint?: string
  value?: string
  onClick?: () => void
  chevron?: boolean
  right?: React.ReactNode
  disabled?: boolean
}) {
  const inner = (
    <>
      <span className="min-w-0 text-left">
        <span className="block text-sm text-white">{label}</span>
        {hint && <span className="block text-xs text-[#8A8F98] mt-0.5">{hint}</span>}
      </span>
      <span className="flex items-center gap-1.5 shrink-0 min-w-0">
        {value !== undefined && value !== '' && (
          <span className="text-xs text-[#8A8F98] truncate max-w-[180px]">{value}</span>
        )}
        {right}
        {chevron && <ChevronRight className="w-4 h-4 text-[#8A8F98] shrink-0" />}
      </span>
    </>
  )
  const cls = `w-full min-h-[56px] px-1 py-3 flex items-center justify-between gap-3 rounded-xl transition-colors ${
    disabled ? 'opacity-50' : ''
  } ${onClick && !disabled ? 'hover:bg-white/[0.04] active:bg-white/[0.06] cursor-pointer' : ''}`
  if (onClick && !disabled) {
    return (
      <button type="button" onClick={onClick} className={cls}>
        {inner}
      </button>
    )
  }
  return <div className={cls}>{inner}</div>
}

export function SettingsSection({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <section className="space-y-1">
      <h3 className="text-xs font-medium uppercase tracking-wider text-[#8A8F98] px-1 pb-1">
        {title}
      </h3>
      {children}
    </section>
  )
}

// Global back-button rule: prominent icon-only 48px circle, no text
// naming the previous page next to it. Every screen uses this one
// button — the screen title stays beside it, the parent-page label
// ("Settings", "Back", ...) never does.
export function ProminentBackButton({ onBack }: { onBack: () => void }) {
  return (
    <button
      type="button"
      onClick={onBack}
      aria-label="Back"
      className="w-12 h-12 shrink-0 rounded-full bg-white/10 border border-white/20 text-white hover:bg-white/20 active:bg-white/25 flex items-center justify-center transition-colors"
    >
      <ChevronLeft className="w-7 h-7" strokeWidth={2.5} />
    </button>
  )
}

export function SettingsSubHeader({
  title,
  onBack,
}: {
  title: string
  onBack: () => void
}) {
  return (
    <div className="flex items-center gap-3 min-w-0">
      <ProminentBackButton onBack={onBack} />
      <h2 className="text-lg font-medium tracking-tight text-white truncate">{title}</h2>
    </div>
  )
}

export function SettingsOptionRow({
  label,
  hint,
  selected,
  onSelect,
}: {
  label: string
  hint?: string
  selected: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="w-full min-h-[52px] px-1 py-2.5 flex items-center justify-between gap-3 rounded-xl hover:bg-white/[0.04] active:bg-white/[0.06] transition-colors text-left"
    >
      <span className="min-w-0">
        <span className="block text-sm text-white">{label}</span>
        {hint && <span className="block text-xs text-[#8A8F98] mt-0.5">{hint}</span>}
      </span>
      {selected && <Check className="w-4 h-4 text-white shrink-0" />}
    </button>
  )
}

export function SettingsNote({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-[#8A8F98] leading-relaxed px-1 pt-1">{children}</p>
}
