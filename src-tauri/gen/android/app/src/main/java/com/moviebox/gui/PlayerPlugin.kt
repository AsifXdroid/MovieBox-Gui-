package com.moviebox.gui

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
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

private data class DetectedPlayerOption(
  val id: String,
  val label: String,
  val packageName: String?,
  val isMx: Boolean,
  val isBuiltin: Boolean = false,
)

@TauriPlugin
class PlayerPlugin(private val activity: Activity) : Plugin(activity) {

  private val mxPackages = listOf(
    "com.mxtech.videoplayer.pro",
    "com.mxtech.videoplayer.ad",
    "com.mxtech.videoplayer.gold",
    "com.mxtech.videoplayer",
  )

  private fun isInstalled(pkg: String): Boolean {
    return try {
      activity.packageManager.getPackageInfo(pkg, 0)
      true
    } catch (_: PackageManager.NameNotFoundException) {
      false
    }
  }

  private fun findMxPackage(): String? {
    return mxPackages.firstOrNull { isInstalled(it) }
  }

  private fun resolveTargetPackage(player: String): String? {
    return when (player.lowercase()) {
      "mx" -> findMxPackage()
      "vlc" -> if (isInstalled("org.videolan.vlc")) "org.videolan.vlc" else null
      "mpv" -> if (isInstalled("is.xyz.mpv")) "is.xyz.mpv" else null
      else -> null
    }
  }

  private fun queryAllVideoPlayers(): List<DetectedPlayerOption> {
    val options = mutableListOf<DetectedPlayerOption>()
    val seenPackages = mutableSetOf<String>()

    findMxPackage()?.let { pkg ->
      seenPackages.add(pkg)
      val label = if (pkg.endsWith(".pro")) "MX Player Pro" else "MX Player"
      options.add(DetectedPlayerOption("mx", label, pkg, isMx = true))
    }

    options.add(
      DetectedPlayerOption(
        id = "builtin",
        label = "Built-in Player",
        packageName = null,
        isMx = false,
        isBuiltin = true,
      ),
    )

    if (isInstalled("org.videolan.vlc")) {
      seenPackages.add("org.videolan.vlc")
      options.add(DetectedPlayerOption("vlc", "VLC", "org.videolan.vlc", isMx = false))
    }

    if (isInstalled("is.xyz.mpv")) {
      seenPackages.add("is.xyz.mpv")
      options.add(DetectedPlayerOption("mpv", "MPV", "is.xyz.mpv", isMx = false))
    }

    // Discover any other video/* players installed on the phone (Samsung Video, Nova, Just Player, etc.)
    try {
      val probeIntent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(Uri.parse("content://${activity.packageName}.fileprovider/probe.mp4"), "video/mp4")
      }
      val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        activity.packageManager.queryIntentActivities(
          probeIntent,
          PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()),
        )
      } else {
        @Suppress("DEPRECATION")
        activity.packageManager.queryIntentActivities(probeIntent, PackageManager.MATCH_DEFAULT_ONLY)
      }
      for (info in resolved) {
        val pkg = info.activityInfo?.packageName ?: continue
        if (pkg == activity.packageName || !seenPackages.add(pkg)) continue
        val appLabel = info.loadLabel(activity.packageManager)?.toString()?.trim().orEmpty()
        val display = if (appLabel.isNotEmpty()) appLabel else pkg
        val isMx = pkg.startsWith("com.mxtech.videoplayer")
        options.add(DetectedPlayerOption(pkg, display, pkg, isMx = isMx))
      }
    } catch (_: Exception) {
      // Ignore PackageManager query errors on restricted ROMs
    }

    return options
  }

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
    val ret = JSObject()
    ret.put("positionSeconds", PlayerActivity.lastPositionSeconds)
    ret.put("nextRequested", PlayerActivity.nextRequested)
    ret.put("prevRequested", PlayerActivity.prevRequested)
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

  private fun buildPlaybackIntent(args: LaunchPlayerArgs, targetPkg: String?, useDirectUrl: Boolean): Intent {
    val isLocal = args.isLocal ?: false
    val chosenUrl = if (useDirectUrl && !args.directUrl.isNullOrBlank()) {
      args.directUrl!!
    } else {
      args.url
    }

    val mediaUri: Uri = if (isLocal) {
      val file = File(chosenUrl)
      FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
    } else {
      Uri.parse(chosenUrl)
    }

    val headerList = args.headers ?: emptyList()
    return Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(mediaUri, "video/*")
      putExtra("title", args.title ?: "MovieBox")
      putExtra("decode_mode", 1) // MX Player hardware decoding hint
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      if (isLocal) {
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      if (headerList.isNotEmpty()) {
        putExtra("headers", headerList.toTypedArray())
      }
      val sub = args.subtitleUrl
      if (!sub.isNullOrBlank()) {
        val subUri = Uri.parse(sub)
        putExtra("subs", arrayOf(subUri))
        putExtra("subs.enable", arrayOf(subUri))
        putExtra("subtitles_location", sub)
      }
      if (targetPkg != null) {
        setPackage(targetPkg)
      }
    }
  }

  @Command
  fun launchPlayer(invoke: Invoke) {
    val args = invoke.parseArgs(LaunchPlayerArgs::class.java)
    if (args.url.isBlank()) {
      invoke.reject("Empty stream URL")
      return
    }

    // Batch 2: MX/VLC were removed from the player choice — every request
    // is forced to the built-in player, whatever `player` was asked for
    // (mx/vlc/chooser/mpv/etc.). buildPlaybackIntent,
    // queryAllVideoPlayers and resolveTargetPackage below are kept only as
    // dead fallback and are no longer called from here.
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
    if (!apk.exists() || !apkPathEndsWithApk(args.apkPath)) {
      invoke.reject("Downloaded APK not found")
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
}
