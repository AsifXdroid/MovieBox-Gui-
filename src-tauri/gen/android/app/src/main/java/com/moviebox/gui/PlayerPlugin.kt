package com.moviebox.gui

import android.app.Activity
import android.app.AlertDialog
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
  var title: String = "MovieBox"
  var player: String = "chooser"
  var subtitleUrl: String? = null
  var directSubtitleUrl: String? = null
  var headers: List<String> = emptyList()
  var isLocal: Boolean = false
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
    val found = mutableListOf("chooser", "builtin")
    if (findMxPackage() != null) found.add("mx")
    if (isInstalled("org.videolan.vlc")) found.add("vlc")
    if (isInstalled("is.xyz.mpv")) found.add("mpv")

    val ret = JSObject()
    ret.put("players", org.json.JSONArray(found))
    invoke.resolve(ret)
  }

  private fun launchBuiltinPlayer(args: LaunchPlayerArgs) {
    val chosenUrl = if (!args.isLocal && !args.directUrl.isNullOrBlank()) {
      args.directUrl!!
    } else {
      args.url
    }
    val chosenSub = if (!args.isLocal && !args.directSubtitleUrl.isNullOrBlank()) {
      args.directSubtitleUrl!!
    } else {
      args.subtitleUrl
    }
    val intent = Intent(activity, PlayerActivity::class.java).apply {
      putExtra(PlayerActivity.EXTRA_URL, chosenUrl)
      putExtra(PlayerActivity.EXTRA_PROXY_URL, args.url)
      putExtra(PlayerActivity.EXTRA_TITLE, args.title)
      putExtra(PlayerActivity.EXTRA_SUBTITLE_URL, chosenSub)
      putStringArrayListExtra(PlayerActivity.EXTRA_HEADERS, ArrayList(args.headers))
      putExtra(PlayerActivity.EXTRA_IS_LOCAL, args.isLocal)
    }
    activity.startActivity(intent)
  }

  private fun buildPlaybackIntent(args: LaunchPlayerArgs, targetPkg: String?, useDirectUrl: Boolean): Intent {
    val chosenUrl = if (useDirectUrl && !args.directUrl.isNullOrBlank()) {
      args.directUrl!!
    } else {
      args.url
    }

    val mediaUri: Uri = if (args.isLocal) {
      val file = File(chosenUrl)
      FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
    } else {
      Uri.parse(chosenUrl)
    }

    return Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(mediaUri, "video/*")
      putExtra("title", args.title)
      putExtra("decode_mode", 1) // MX Player hardware decoding hint
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      if (args.isLocal) {
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      if (args.headers.isNotEmpty()) {
        putExtra("headers", args.headers.toTypedArray())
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

    try {
      val requested = args.player.lowercase()
      if (requested == "builtin") {
        launchBuiltinPlayer(args)
        val res = JSObject()
        res.put("message", "Opened in Built-in Player")
        invoke.resolve(res)
        return
      }

      val explicitPkg = if (requested != "chooser") resolveTargetPackage(requested) else null

      if (explicitPkg != null) {
        val useDirect = explicitPkg.startsWith("com.mxtech.videoplayer")
        val intent = buildPlaybackIntent(args, explicitPkg, useDirectUrl = useDirect)
        activity.startActivity(intent)
        val res = JSObject()
        val label = if (useDirect) "MX Player" else requested.uppercase()
        res.put("message", "Opened in $label")
        invoke.resolve(res)
        return
      }

      // "Ask" mode (chooser): show native player picker prioritizing MX Player, Built-in, then VLC/MPV/others
      val players = queryAllVideoPlayers()
      val labels = players.map { it.label }.toMutableList()
      labels.add("Other app (System Chooser)")

      activity.runOnUiThread {
        try {
          AlertDialog.Builder(activity, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle("Play with")
            .setItems(labels.toTypedArray()) { _, which ->
              try {
                if (which < players.size) {
                  val picked = players[which]
                  if (picked.isBuiltin) {
                    launchBuiltinPlayer(args)
                  } else {
                    val intent = buildPlaybackIntent(args, picked.packageName, useDirectUrl = picked.isMx)
                    activity.startActivity(intent)
                  }
                  val res = JSObject()
                  res.put("message", "Opened in ${picked.label}")
                  invoke.resolve(res)
                } else {
                  val chooser = Intent.createChooser(
                    buildPlaybackIntent(args, null, useDirectUrl = false),
                    "Play ${args.title}",
                  )
                  chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                  activity.startActivity(chooser)
                  val res = JSObject()
                  res.put("message", "Opened system chooser")
                  invoke.resolve(res)
                }
              } catch (e: Exception) {
                invoke.reject("Failed to launch selected player: ${e.message}")
              }
            }
            .setOnCancelListener {
              val res = JSObject()
              res.put("message", "Cancelled")
              invoke.resolve(res)
            }
            .show()
        } catch (e: Exception) {
          invoke.reject("Failed to show player picker: ${e.message}")
        }
      }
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
