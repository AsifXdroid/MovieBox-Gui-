Bundled mpv is staged here by CI (desktop-release.yml) before the
Linux/Windows desktop build: mpv binary (+ lib/ on Linux, DLLs on
Windows) plus licence texts. This placeholder keeps the resources
path valid for local builds; with no binary present the app falls
back to a system mpv/vlc. Android never bundles this directory
(platform config only: tauri.linux.conf.json / tauri.windows.conf.json).
