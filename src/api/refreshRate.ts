import { invoke } from '@tauri-apps/api/core'

/**
 * Smooth scrolling — display refresh rate (Track 2).
 *
 * The native side lives in the existing `android-player` mobile plugin
 * (PlayerPlugin.kt): `getMaxRefreshRate` / `getRefreshRateMode` /
 * `setRefreshRate`. No Rust changes were needed — the plugin is already
 * registered from lib.rs, and these commands ride the same registration.
 * The Settings track should import from here (do NOT duplicate these
 * wrappers in src/api/moviebox.ts).
 *
 * Modes:
 * - "auto": no preference — the OS / LTPO panel decides (default,
 *   battery-friendly). NEVER force a constant 120Hz.
 * - "60": cap at 60Hz.
 * - "max": request the highest refresh rate the panel supports (90/120Hz
 *   where the device and OS allow it). A request, never a guarantee:
 *   battery saver, thermal throttling, OEM policy or a user-forced 60Hz
 *   can still cap it.
 *
 * Desktop: the Android plugin does not exist there, so the getters return
 * null and `setRefreshRate` rejects — the UI should hide the setting.
 */
export type RefreshRateMode = 'auto' | '60' | 'max'

export interface RefreshRateInfo {
  /** Highest refresh rate (Hz) any display mode supports, e.g. 90 or 120. */
  maxRefreshRate: number
  /** Refresh rate (Hz) the display is running at right now. */
  currentRefreshRate: number
  /** Distinct refresh rates (Hz) the display supports, ascending. */
  supportedRates: number[]
}

export interface RefreshRateResult {
  mode: RefreshRateMode
  /** Requested rate for "60" / "max"; the current rate for "auto". */
  appliedRate: number
}

const PLUGIN = 'plugin:android-player'

function isRefreshRateMode(value: string): value is RefreshRateMode {
  return value === 'auto' || value === '60' || value === 'max'
}

/** Null on desktop / any build without the Android plugin. */
export async function getMaxRefreshRate(): Promise<RefreshRateInfo | null> {
  try {
    return await invoke<RefreshRateInfo>(`${PLUGIN}|getMaxRefreshRate`)
  } catch {
    return null
  }
}

/** Persisted mode ("auto" when never set). Null on desktop. */
export async function getRefreshRateMode(): Promise<RefreshRateMode | null> {
  try {
    const { mode } = await invoke<{ mode: string }>(`${PLUGIN}|getRefreshRateMode`)
    return isRefreshRateMode(mode) ? mode : null
  } catch {
    return null
  }
}

/** Persists the mode on-device and applies it to the window immediately. */
export async function setRefreshRate(mode: RefreshRateMode): Promise<RefreshRateResult> {
  return invoke<RefreshRateResult>(`${PLUGIN}|setRefreshRate`, { mode })
}
