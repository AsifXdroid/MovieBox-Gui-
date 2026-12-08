# Android in-app updates

MovieBox GUI (Android) can update itself from a GitHub Release — no need
to go to GitHub and rebuild by hand. This document explains how it works,
what you must set up once, and what can go wrong.

## How it works

1. **CI builds the APK.** `.github/workflows/android-release.yml` runs
   when `main` changes (or on a `v*` tag / manual run). It builds the
   Tauri Android APK, signs it with the release key, and publishes it to
   a GitHub Release as `MovieBox-Android-<version>.apk` (+ `SHA256SUMS`).
   The version comes from `src-tauri/tauri.conf.json`.
2. **The app checks on open (Android only).** On startup, if
   auto-update is on, the app asks
   `https://api.github.com/repos/AsifXdroid/MovieBox-Gui-/releases/latest`
   and compares the release tag with its own version
   (`CARGO_PKG_VERSION`). Automatic checks run at most once every
   6 hours; **Check for updates** in Settings always forces a check.
   The last-check time and the auto-update toggle are saved in
   `config.json` (`auto_update`, `last_update_check`), so they persist.
3. **Download.** If a newer signed APK exists, the app shows a banner
   (Home) and a card (Settings) with the version and release notes.
   **Download update** streams the APK into the app cache dir with a
   progress bar. Only an asset named exactly
   `MovieBox-Android-<version>.apk` is ever offered — a debug/unsigned
   APK is never offered as an update.
4. **Install.** **Install update** opens the Android system package
   installer via a FileProvider URI. **Android cannot install silently:**
   the user must tap **Install** in the system installer.

## The signing key — back this up

The release APK is signed with a dedicated key created for this app:

- Keystore: `moviebox-release.keystore` (kept OUTSIDE the repo)
- Alias: `moviebox`, RSA 2048, validity 10000 days, CN=MovieBox
- Passwords: stored only in the local `KEEP-SAFE.txt` next to the
  keystore — never in the repo, never in chat.

**Losing the keystore or its passwords means no future update can ever
install over the current app.** Android will refuse the install, and
users would have to uninstall and reinstall (losing local data). Back
up the keystore file and `KEEP-SAFE.txt` somewhere safe — e.g. a
password manager / encrypted USB — and keep a second copy elsewhere.
The first release APK **must** be signed with this key; every later
release must use the same key too.

## Add the 4 secrets to the repo (one-time)

GitHub repo → **Settings → Secrets and variables → Actions → New
repository secret**, add these four:

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | base64 of the `moviebox-release.keystore` file (`base64 -w0 moviebox-release.keystore`) |
| `ANDROID_KEYSTORE_PASSWORD` | keystore (store) password from `KEEP-SAFE.txt` |
| `ANDROID_KEY_ALIAS` | `moviebox` |
| `ANDROID_KEY_PASSWORD` | key password from `KEEP-SAFE.txt` |

Without these secrets the workflow still builds, but only a **debug
(unsigned) APK**, uploaded as a workflow artifact — it is never
published to a Release and the in-app updater will never offer it,
because a debug APK cannot update a release install.

> PKCS12 note: the keystore is PKCS12, which uses ONE password for
> both the store and the key — keytool ignores a separate key
> password. So set `ANDROID_KEY_PASSWORD` to the SAME value as
> `ANDROID_KEYSTORE_PASSWORD`.

> Note: the workflow file itself could not be pushed by the Muse
> GitHub App (GitHub returns 403 for `.github/workflows/` from an App
> token). Add `.github/workflows/android-release.yml` once via the
> GitHub web UI (Add file → Create new file) or from your own git
> checkout, then the workflow runs from then on.

## Trigger a release

1. Bump the version in `src-tauri/tauri.conf.json` **and**
   `src-tauri/Cargo.toml` (they must match — the updater compares
   against the Cargo version).
2. Push to `main` (or push a `v<version>` tag).
3. CI builds, signs and publishes `MovieBox-Android-<version>.apk`.
4. Open the app on a phone with the previous version installed: it
   should offer the update.

`versionCode` is set in CI from the GitHub run number, so it always
increases — Android refuses updates with a lower versionCode.

## "Install unknown apps" permission

Android 8+ requires the app to be allowed to install other apps.
The first time you tap **Install update**, if the permission is off,
the app says so and offers **Allow installs from MovieBox**, which
opens the system settings page for this app. Turn it on, go back, and
tap Install again. The app needs `REQUEST_INSTALL_PACKAGES` (already
in `AndroidManifest.xml`).

## What this does NOT do

- **No silent install.** Android forbids it for sideloaded apps.
- **No Play Store updates.** If the app was installed from the Play
  Store, a sideloaded update signed with a different key will fail.
  This flow is for the GitHub-release APK only.
- **Desktop not yet.** `install_app_update` on desktop returns a clear
  "Android only" error. Desktop updates need the Tauri updater /
  installer flow and are a separate piece of work.
- **No release = no update.** If no GitHub Release exists yet, the
  check reports that plainly instead of failing silently.

## Files involved

- Rust: `src-tauri/src/app_update.rs` (check / download / install
  commands), wired into `src-tauri/src/lib.rs`
  (`check_app_update`, `download_app_update`, `install_app_update`,
  `open_install_settings`, `get_update_settings`,
  `save_update_settings`).
- Android: `PlayerPlugin.kt` (`installUpdate`, `openInstallSettings`),
  `AndroidManifest.xml` (`REQUEST_INSTALL_PACKAGES`, FileProvider).
- Frontend: `src/api/moviebox.ts` (typed wrappers),
  `src/components/AppUpdate.tsx` (banner + Settings card),
  `src/App.tsx` (auto-check on open, Settings section).
- CI: `.github/workflows/android-release.yml` (this doc's workflow).

## First-run checklist (not done yet)

- [ ] Add the 4 secrets above.
- [ ] Add the workflow file to the repo (see note above).
- [ ] Merge `muse` → `main`, bump version to 0.1.1, push.
- [ ] Check the CI run: signed APK published to the Release.
- [ ] Install that APK on a real phone, then bump to 0.1.2, push, and
      test the in-app update flow end to end. **This has not been
      tested on a phone yet.**
