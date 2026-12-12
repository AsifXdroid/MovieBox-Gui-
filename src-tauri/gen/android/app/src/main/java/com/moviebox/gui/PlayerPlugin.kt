package com.moviebox.gui

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.content.ContentValues
import android.content.pm.PackageManager
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.Settings
import android.view.Display
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class LaunchPlayerArgs {
  var url: String = ""
  var directUrl: String? = null
  var title: String? = "MovieBox"
  var player: String? = "builtin"
  var subtitleUrl: String? = null
  var directSubtitleUrl: String? = null
  var headers: List<String>? = null
  var isLocal: Boolean? = false
  var resumeSeconds: Long? = null
  var nextSeason: Int? = null
  var nextEpisode: Int? = null
  var prevSeason: Int? = null
  var prevEpisode: Int? = null
  var autoNext: Boolean? = null
  var captionTheme: String? = null
  var captionsEnabled: Boolean? = null
  var captionSize: Int? = null
  var speed: Float? = null
  var brightness: Float? = null
  var volume: Float? = null
  var quality: String? = null
  var qualityOptions: String? = null
}

@InvokeArg
class InstallUpdateArgs {
  var apkPath: String = ""
}

@InvokeArg
class OpenMagnetArgs {
  var magnetUri: String = ""
}

@InvokeArg
class OpenUrlArgs {
  var url: String = ""
}

@InvokeArg
class SetDownloadServiceArgs {
  var active: Boolean = false
  var title: String? = null
  var percent: Int? = null
}

@InvokeArg
class NotifyDownloadDoneArgs {
  var title: String = ""
  var success: Boolean = false
}

@InvokeArg
class PublishDownloadArgs {
  var path: String = ""
  var displayName: String = ""
}

@InvokeArg
class SetRefreshRateArgs {
  var mode: String = "auto"
}

@TauriPlugin
class PlayerPlugin(private val activity: Activity) : Plugin(activity) {

  @Command
  fun detectPlayers(invoke: Invoke) {
    // Batch 2: MX/VLC removed from the player choice — built-in only.
    val ret = JSObject()
    ret.put("players", org.json.JSONArray(listOf("builtin")))
    invoke.resolve(ret)
  }

  @Command
  fun getPlayerState(invoke: Invoke) {
    // Never rejects: missing state resolves as zeros/false.
    // Consume next/prev requests on read so duplicate polls cannot double-advance.
    val (nextReq, prevReq) = synchronized(PlayerActivity) {
      val n = PlayerActivity.nextRequested
      val p = PlayerActivity.prevRequested
      PlayerActivity.nextRequested = false
      PlayerActivity.prevRequested = false
      n to p
    }
    val ret = JSObject()
    ret.put("positionSeconds", PlayerActivity.lastPositionSeconds)
    ret.put("durationSeconds", PlayerActivity.lastDurationSeconds)
    ret.put("nextRequested", nextReq)
    ret.put("prevRequested", prevReq)
    ret.put("ended", PlayerActivity.ended)
    ret.put("closed", PlayerActivity.closed)
    ret.put("autoNextPending", PlayerActivity.autoNextPending)
    invoke.resolve(ret)
  }

  private fun launchBuiltinPlayer(args: LaunchPlayerArgs) {
    val isLocal = args.isLocal ?: false
    val chosenUrl = if (!isLocal && !args.directUrl.isNullOrBlank()) {
      args.directUrl!!
    } else {
      args.url
    }
    val chosenSub = if (!isLocal && !args.directSubtitleUrl.isNullOrBlank()) {
      args.directSubtitleUrl!!
    } else {
      args.subtitleUrl
    }
    val headerList = args.headers ?: emptyList()
    val intent = Intent(activity, PlayerActivity::class.java).apply {
      putExtra(PlayerActivity.EXTRA_URL, chosenUrl)
      putExtra(PlayerActivity.EXTRA_PROXY_URL, args.url)
      putExtra(PlayerActivity.EXTRA_TITLE, args.title ?: "MovieBox")
      putExtra(PlayerActivity.EXTRA_SUBTITLE_URL, chosenSub)
      putStringArrayListExtra(PlayerActivity.EXTRA_HEADERS, ArrayList(headerList))
      putExtra(PlayerActivity.EXTRA_IS_LOCAL, isLocal)
      putExtra(PlayerActivity.EXTRA_RESUME_SECONDS, args.resumeSeconds ?: 0L)
      putExtra(PlayerActivity.EXTRA_NEXT_SEASON, args.nextSeason ?: -1)
      putExtra(PlayerActivity.EXTRA_NEXT_EPISODE, args.nextEpisode ?: -1)
      putExtra(PlayerActivity.EXTRA_PREV_SEASON, args.prevSeason ?: -1)
      putExtra(PlayerActivity.EXTRA_PREV_EPISODE, args.prevEpisode ?: -1)
      putExtra(PlayerActivity.EXTRA_AUTO_NEXT, args.autoNext ?: true)
      putExtra(PlayerActivity.EXTRA_CAPTION_THEME, args.captionTheme ?: "default")
      putExtra(PlayerActivity.EXTRA_CAPTIONS_ENABLED, args.captionsEnabled ?: true)
      putExtra(PlayerActivity.EXTRA_CAPTION_SIZE, args.captionSize ?: 100)
      putExtra(PlayerActivity.EXTRA_SPEED, args.speed ?: 1f)
      putExtra(PlayerActivity.EXTRA_BRIGHTNESS, args.brightness ?: -1f)
      putExtra(PlayerActivity.EXTRA_VOLUME, args.volume ?: -1f)
      putExtra(PlayerActivity.EXTRA_QUALITY, args.quality ?: "auto")
      putExtra(PlayerActivity.EXTRA_QUALITY_OPTIONS, args.qualityOptions)
    }
    activity.startActivity(intent)
  }

  @Command
  fun launchPlayer(invoke: Invoke) {
    val args = invoke.parseArgs(LaunchPlayerArgs::class.java)
    if (args.url.isBlank()) {
      invoke.reject("Empty stream URL")
      return
    }

    try {
      launchBuiltinPlayer(args)
      val res = JSObject()
      res.put("message", "Opened in Built-in Player")
      invoke.resolve(res)
    } catch (e: Exception) {
      invoke.reject("Failed to launch player: ${e.message}")
    }
  }

  // --- In-app updates (Android) -------------------------------------------
  // Android cannot install silently. installUpdate only opens the system
  // package installer for a downloaded APK (FileProvider URI). The user
  // must tap Install there, and the APK must be signed with the SAME key
  // as the installed app or Android refuses the install.
  //
  // Requires android.permission.REQUEST_INSTALL_PACKAGES (AndroidManifest)
  // and the FileProvider already declared there.

  @Command
  fun installUpdate(invoke: Invoke) {
    val args = invoke.parseArgs(InstallUpdateArgs::class.java)
    if (args.apkPath.isBlank()) {
      invoke.reject("Empty APK path")
      return
    }
    val apk = File(args.apkPath)
    if (!apk.exists()) {
      invoke.reject("Downloaded APK not found")
      return
    }
    if (!apkPathEndsWithApk(args.apkPath)) {
      invoke.reject("Update file is not an APK")
      return
    }
    // Android 8+: the app must be allowed to install unknown apps.
    // Do NOT fail silently — tell the frontend so it can offer to open
    // the system settings page (openInstallSettings below).
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
      !activity.packageManager.canRequestPackageInstalls()
    ) {
      val res = JSObject()
      res.put("status", "needs_permission")
      res.put(
        "message",
        "Allow MovieBox to install apps first: Settings > Install unknown apps",
      )
      invoke.resolve(res)
      return
    }
    try {
      val apkUri = FileProvider.getUriForFile(
        activity,
        "${activity.packageName}.fileprovider",
        apk,
      )
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(apkUri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      activity.startActivity(intent)
      val res = JSObject()
      res.put("status", "launched")
      res.put("message", "Installer opened — tap Install to update")
      invoke.resolve(res)
    } catch (e: Exception) {
      invoke.reject("Failed to launch installer: ${e.message}")
    }
  }

  private fun apkPathEndsWithApk(path: String): Boolean {
    return path.lowercase().endsWith(".apk")
  }

  @Command
  fun openInstallSettings(invoke: Invoke) {
    try {
      val intent = Intent(
        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        Uri.parse("package:${activity.packageName}"),
      ).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      activity.startActivity(intent)
      invoke.resolve(JSObject())
    } catch (e: Exception) {
      invoke.reject("Failed to open install settings: ${e.message}")
    }
  }

  // --- Torrent magnets (Chunk 3) -------------------------------------------
  // The built-in player cannot play magnets, and neither can MX/VLC — only
  // a dedicated torrent-streaming app can. So a magnet Release is handed to
  // Android's chooser instead of ExoPlayer. When no app handles the magnet:
  // scheme the chooser cannot open, and the frontend shows the graceful
  // "no torrent app" message (install one, or add a debrid key to play
  // in-app). The <queries> magnet intent in AndroidManifest.xml is what
  // lets resolveActivity() see torrent apps on Android 11+; the
  // ActivityNotFoundException catch is the backstop when it cannot.
  @Command
  fun openMagnet(invoke: Invoke) {
    val args = invoke.parseArgs(OpenMagnetArgs::class.java)
    val magnetUri = args.magnetUri.trim()
    if (!magnetUri.startsWith("magnet:?xt=urn:btih:")) {
      invoke.reject("Not a magnet link")
      return
    }
    try {
      val viewIntent = Intent(Intent.ACTION_VIEW, Uri.parse(magnetUri)).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      if (viewIntent.resolveActivity(activity.packageManager) == null) {
        val res = JSObject()
        res.put("status", "no_app")
        res.put(
          "message",
          "No torrent app installed — install one, or add a debrid key to play inside the app",
        )
        invoke.resolve(res)
        return
      }
      val chooser = Intent.createChooser(viewIntent, "Open magnet link with").apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      activity.startActivity(chooser)
      val res = JSObject()
      res.put("status", "launched")
      res.put("message", "Opened in torrent app")
      invoke.resolve(res)
    } catch (e: android.content.ActivityNotFoundException) {
      val res = JSObject()
      res.put("status", "no_app")
      res.put(
        "message",
        "No torrent app installed — install one, or add a debrid key to play inside the app",
      )
      invoke.resolve(res)
    } catch (e: Exception) {
      invoke.reject("Failed to open magnet link: ${e.message}")
    }
  }

  // Bug 4: open an https link outside the app (e.g. the Play Store page
  // for a free torrent app). Android resolves it to the Play Store app
  // when installed, otherwise to the browser.
  @Command
  fun openUrl(invoke: Invoke) {
    val args = invoke.parseArgs(OpenUrlArgs::class.java)
    val url = args.url.trim()
    if (url.isEmpty() || !(url.startsWith("https://") || url.startsWith("http://"))) {
      invoke.reject("Only http(s) links can be opened")
      return
    }
    try {
      val viewIntent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      // No resolveActivity() gate: on Android 11+ it returns null unless
      // the manifest <queries> declares the scheme (now declared for
      // https/http), and that false "no app" made Settings links look
      // dead. startActivity throws ActivityNotFoundException when there
      // truly is no handler — that is the honest signal.
      activity.startActivity(viewIntent)
      invoke.resolve()
    } catch (e: android.content.ActivityNotFoundException) {
      invoke.reject("No app can open this link")
    } catch (e: Exception) {
      invoke.reject("Failed to open link: ${e.message}")
    }
  }

  // --- Smooth scrolling: display refresh rate (Track 2) -----------------
  // A WebView renders at whatever rate the window asks for — there is no
  // manifest/WebView flag that unlocks 90/120Hz on its own. So this plugin
  // requests the rate at the window level and the Chromium WebView follows:
  //   WindowManager.LayoutParams.preferredDisplayModeId = the
  //     highest-refresh Display.Mode at the current resolution (from
  //     Display.getSupportedModes()). Window has no setFrameRate method —
  //     that API lives on Surface, which a window does not expose — so the
  //     display mode id is the way to request a rate here.
  // The system may still override (battery saver, thermal throttling, OEM
  // policy, or a user-forced 60Hz) — "max" is a request, never a guarantee.
  // Nothing here forces a constant 120Hz: "auto" (the default) clears the
  // preference and lets the OS/LTPO panel decide, which is also the
  // battery-friendly choice.
  // The chosen mode is persisted in SharedPreferences and re-applied from
  // MainActivity.onResume / onWindowFocusChanged, because the OS and
  // Chromium reset the window preference when the window loses focus.
  companion object {
    private const val REFRESH_PREFS = "moviebox_refresh_rate"
    private const val REFRESH_MODE_KEY = "mode"
    const val REFRESH_MODE_AUTO = "auto"
    const val REFRESH_MODE_60 = "60"
    const val REFRESH_MODE_MAX = "max"

    fun savedRefreshRateMode(activity: Activity): String {
      return activity.getSharedPreferences(REFRESH_PREFS, Context.MODE_PRIVATE)
        .getString(REFRESH_MODE_KEY, REFRESH_MODE_AUTO) ?: REFRESH_MODE_AUTO
    }

    fun applySavedRefreshRate(activity: Activity) {
      applyRefreshRateMode(activity, savedRefreshRateMode(activity))
    }

    fun maxSupportedRefreshRate(activity: Activity): Float {
      val display = activityDisplay(activity) ?: return 60f
      var max = 0f
      for (mode in display.supportedModes) {
        if (mode.refreshRate > max) max = mode.refreshRate
      }
      return if (max > 0f) max else display.refreshRate
    }

    fun currentRefreshRate(activity: Activity): Float {
      return activityDisplay(activity)?.refreshRate ?: 60f
    }

    fun supportedRefreshRates(activity: Activity): List<Float> {
      val display = activityDisplay(activity) ?: return listOf(60f)
      return display.supportedModes.map { it.refreshRate }.distinct().sorted()
    }

    private fun activityDisplay(activity: Activity): Display? {
      return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        activity.display
      } else {
        @Suppress("DEPRECATION")
        activity.windowManager.defaultDisplay
      }
    }

    /** Display.Mode id with the target refresh rate at the current
     *  resolution — a mode with a different width/height is ignored by the
     *  system. Null when no such mode exists. */
    private fun modeIdForRate(activity: Activity, targetRate: Float): Int? {
      val display = activityDisplay(activity) ?: return null
      val current = display.mode
      val best = display.supportedModes
        .filter {
          it.physicalWidth == current.physicalWidth &&
            it.physicalHeight == current.physicalHeight
        }
        .filter { kotlin.math.abs(it.refreshRate - targetRate) < 0.5f }
        .maxByOrNull { it.refreshRate }
        ?: return null
      return best.modeId
    }

    fun applyRefreshRateMode(activity: Activity, mode: String) {
      if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) {
        activity.runOnUiThread { applyRefreshRateMode(activity, mode) }
        return
      }
      try {
        val window = activity.window ?: return
        when (mode) {
          REFRESH_MODE_60 -> applyRate(window, activity, 60f)
          REFRESH_MODE_MAX -> applyRate(window, activity, maxSupportedRefreshRate(activity))
          else -> clearRatePreference(window)
        }
      } catch (_: Exception) {
        // A failed refresh-rate request must never break playback or
        // startup; the display simply stays at whatever the system chose.
      }
    }

    private fun applyRate(window: android.view.Window, activity: Activity, rate: Float) {
      // Window has no setFrameRate API — the window-level way to request
      // a refresh rate is the display mode id (API 23+).
      val modeId = modeIdForRate(activity, rate) ?: return
      val attrs = window.attributes
      attrs.preferredDisplayModeId = modeId
      window.attributes = attrs
    }

    private fun clearRatePreference(window: android.view.Window) {
      val attrs = window.attributes
      attrs.preferredDisplayModeId = 0
      window.attributes = attrs
    }
  }

  // --- In-app torrent streaming -----------------------------------------
  // Wi-Fi-only gate: the Rust side cannot see the network type, so the
  // frontend asks here before starting a torrent stream. A torrent can
  // eat a mobile-data plan in minutes, so in-app streaming only runs on
  // Wi-Fi; on mobile data the app falls back to opening the magnet in a
  // torrent app instead. Never rejects — unknown means "not Wi-Fi".
  @Command
  fun isWifiConnected(invoke: Invoke) {
    val ret = JSObject()
    var wifi = false
    try {
      val cm = activity.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      val caps = cm?.getNetworkCapabilities(cm.activeNetwork)
      wifi = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
    } catch (_: Exception) {
      wifi = false
    }
    ret.put("wifi", wifi)
    invoke.resolve(ret)
  }

  // Network type for the large-file mobile-data warning: "wifi"
  // (Wi-Fi or Ethernet — unmetered), "cellular" (mobile data), or
  // "unknown" (no network / can't tell — the UI must not block).
  @Command
  fun getNetworkType(invoke: Invoke) {
    val ret = JSObject()
    var type = "unknown"
    try {
      val cm = activity.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      val caps = cm?.getNetworkCapabilities(cm.activeNetwork)
      type = when {
        caps == null -> "unknown"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
          caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "wifi"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
        else -> "unknown"
      }
    } catch (_: Exception) {
      type = "unknown"
    }
    ret.put("type", type)
    invoke.resolve(ret)
  }

  @Command
  fun getMaxRefreshRate(invoke: Invoke) {
    val ret = JSObject()
    ret.put("maxRefreshRate", maxSupportedRefreshRate(activity).toDouble())
    ret.put("currentRefreshRate", currentRefreshRate(activity).toDouble())
    ret.put(
      "supportedRates",
      org.json.JSONArray(supportedRefreshRates(activity).map { it.toDouble() }),
    )
    invoke.resolve(ret)
  }

  @Command
  fun getRefreshRateMode(invoke: Invoke) {
    val ret = JSObject()
    ret.put("mode", savedRefreshRateMode(activity))
    invoke.resolve(ret)
  }

  @Command
  fun setRefreshRate(invoke: Invoke) {
    val args = invoke.parseArgs(SetRefreshRateArgs::class.java)
    val mode = args.mode.trim().lowercase()
    if (mode != REFRESH_MODE_AUTO && mode != REFRESH_MODE_60 && mode != REFRESH_MODE_MAX) {
      invoke.reject("Unknown refresh-rate mode: $mode (expected auto, 60 or max)")
      return
    }
    activity.getSharedPreferences(REFRESH_PREFS, Context.MODE_PRIVATE)
      .edit().putString(REFRESH_MODE_KEY, mode).apply()
    applyRefreshRateMode(activity, mode)
    val ret = JSObject()
    ret.put("mode", mode)
    ret.put(
      "appliedRate",
      when (mode) {
        REFRESH_MODE_60 -> 60.0
        REFRESH_MODE_MAX -> maxSupportedRefreshRate(activity).toDouble()
        else -> currentRefreshRate(activity).toDouble()
      },
    )
    invoke.resolve(ret)
  }

  // --- Background downloads ---------------------------------------------
  // The Rust download worker drives this: active=true starts the
  // foreground service (process stays alive backgrounded / swiped from
  // Recents, progress notification showing), percent updates re-post
  // the notification, active=false stops it. Never rejects — a failed
  // service start must not fail the download itself.
  @Command
  fun setDownloadService(invoke: Invoke) {
    val args = invoke.parseArgs(SetDownloadServiceArgs::class.java)
    try {
      if (args.active) {
        requestNotificationPermissionIfNeeded()
        val title = args.title?.takeIf { it.isNotBlank() } ?: "Downloading"
        val percent = args.percent ?: -1
        if (downloadServiceRunning) {
          DownloadService.update(activity, title, percent)
        } else {
          DownloadService.start(activity, title, percent)
          downloadServiceRunning = true
        }
      } else {
        DownloadService.stop(activity)
        downloadServiceRunning = false
      }
    } catch (_: Exception) {
      // Download continues in-process regardless; only the keep-alive
      // guarantee is lost (e.g. OEM foreground-service restrictions).
    }
    invoke.resolve(JSObject())
  }

  @Command
  fun notifyDownloadDone(invoke: Invoke) {
    val args = invoke.parseArgs(NotifyDownloadDoneArgs::class.java)
    try {
      DownloadService.notifyDone(
        activity,
        args.title.ifBlank { "MovieBox download" },
        args.success,
      )
    } catch (_: Exception) {
    }
    invoke.resolve(JSObject())
  }

  private var downloadServiceRunning: Boolean = false

  private fun requestNotificationPermissionIfNeeded() {
    if (Build.VERSION.SDK_INT < 33) return
    val granted = ContextCompat.checkSelfPermission(
      activity,
      android.Manifest.permission.POST_NOTIFICATIONS,
    ) == PackageManager.PERMISSION_GRANTED
    if (!granted) {
      // Ask once per download start; if the user declines, downloads
      // still run — only the notification is hidden by the system.
      ActivityCompat.requestPermissions(
        activity,
        arrayOf(android.Manifest.permission.POST_NOTIFICATIONS),
        4203,
      )
    }
  }

  // --- Public download folder -------------------------------------------
  // Downloads land in app-private staging first (the Rust downloader
  // needs a real file path for segmented resume). On completion this
  // publishes the file to the public Download/MovieBox folder, visible
  // in any file manager:
  //  - Android 10+ (API 29): MediaStore Downloads collection with
  //    RELATIVE_PATH Download/MovieBox. No permission needed under
  //    scoped storage; IS_PENDING hides the half-copied file.
  //  - Android 9 and below: direct copy into the public Downloads dir
  //    (WRITE_EXTERNAL_STORAGE, maxSdkVersion 28 in the manifest).
  // Runs on a worker thread — copying gigabytes on the main thread
  // would ANR. Resolves {publicPath}; rejects with a plain reason and
  // the caller keeps the staging file (nothing is lost).
  @Command
  fun publishDownload(invoke: Invoke) {
    val args = invoke.parseArgs(PublishDownloadArgs::class.java)
    val source = File(args.path)
    val displayName = args.displayName.ifBlank { source.name }
    Thread {
      try {
        if (!source.exists() || source.length() == 0L) {
          invoke.reject("Downloaded file not found")
          return@Thread
        }
        val publicPath = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          publishViaMediaStore(source, displayName)
        } else {
          publishLegacy(source, displayName)
        }
        val res = JSObject()
        res.put("publicPath", publicPath)
        invoke.resolve(res)
      } catch (e: Exception) {
        invoke.reject("Could not save to Download/MovieBox: ${e.message}")
      }
    }.start()
  }

  private fun publishViaMediaStore(source: File, displayName: String): String {
    val resolver = activity.contentResolver
    val relativePath = "${Environment.DIRECTORY_DOWNLOADS}/MovieBox"
    // Replace a previous copy of the same name instead of piling up
    // "Movie (1).mp4" duplicates on re-download.
    resolver.delete(
      MediaStore.Downloads.EXTERNAL_CONTENT_URI,
      "${MediaStore.MediaColumns.DISPLAY_NAME} = ? AND " +
        "${MediaStore.MediaColumns.RELATIVE_PATH} = ?",
      arrayOf(displayName, "$relativePath/"),
    )
    val values = ContentValues().apply {
      put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
      put(MediaStore.MediaColumns.MIME_TYPE, "video/mp4")
      put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
      put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
      ?: throw IllegalStateException("MediaStore refused the file")
    try {
      val out = resolver.openOutputStream(uri)
        ?: throw IllegalStateException("Could not open the public file")
      out.use { output ->
        source.inputStream().use { input -> input.copyTo(output, 1024 * 1024) }
      }
      val done = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
      resolver.update(uri, done, null, null)
    } catch (e: Exception) {
      resolver.delete(uri, null, null)
      throw e
    }
    val publicDir = Environment.getExternalStoragePublicDirectory(
      Environment.DIRECTORY_DOWNLOADS,
    )
    return File(File(publicDir, "MovieBox"), displayName).absolutePath
  }

  private fun publishLegacy(source: File, displayName: String): String {
    val publicDir = File(
      Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
      "MovieBox",
    )
    if (!publicDir.exists() && !publicDir.mkdirs()) {
      throw IllegalStateException("Could not create Download/MovieBox")
    }
    val dest = File(publicDir, displayName)
    source.inputStream().use { input ->
      dest.outputStream().use { output -> input.copyTo(output, 1024 * 1024) }
    }
    return dest.absolutePath
  }
}
