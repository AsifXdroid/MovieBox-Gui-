package com.moviebox.gui

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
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
    ret.put("nextRequested", nextReq)
    ret.put("prevRequested", prevReq)
    ret.put("ended", PlayerActivity.ended)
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
      if (viewIntent.resolveActivity(activity.packageManager) == null) {
        invoke.reject("No app can open this link")
        return
      }
      activity.startActivity(viewIntent)
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("Failed to open link: ${e.message}")
    }
  }
}
