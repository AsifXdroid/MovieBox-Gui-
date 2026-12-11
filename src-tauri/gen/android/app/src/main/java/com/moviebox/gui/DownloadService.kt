package com.moviebox.gui

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat

/**
 * Foreground service that keeps the app process alive while a Rust
 * download runs, so downloads continue when the app is backgrounded or
 * swiped from Recents, with a visible progress notification.
 *
 * Honest limits: this does not survive force-stop (nothing can), and if
 * the OS still kills the process the in-memory download state is gone —
 * the partial file stays on disk and Retry resumes it. The service
 * itself downloads nothing; the Rust worker does, and drives this
 * notification through PlayerPlugin.setDownloadService.
 */
class DownloadService : Service() {

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val title = intent?.getStringExtra(EXTRA_TITLE) ?: "Downloading"
    val percent = intent?.getIntExtra(EXTRA_PERCENT, -1) ?: -1
    val notification = buildNotification(this, title, percent)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(
        NOTIFICATION_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
      )
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
    // Not sticky: if the process dies, the Rust worker died with it —
    // restarting an empty service would only show a lying notification.
    return START_NOT_STICKY
  }

  companion object {
    const val EXTRA_TITLE = "extra_title"
    const val EXTRA_PERCENT = "extra_percent"
    private const val CHANNEL_ID = "moviebox_downloads"
    private const val NOTIFICATION_ID = 4201
    private const val DONE_NOTIFICATION_ID = 4202

    fun ensureChannel(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val manager =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (manager.getNotificationChannel(CHANNEL_ID) == null) {
        manager.createNotificationChannel(
          NotificationChannel(
            CHANNEL_ID,
            "Downloads",
            NotificationManager.IMPORTANCE_LOW,
          ).apply { description = "MovieBox download progress" },
        )
      }
    }

    private fun openAppIntent(context: Context): PendingIntent {
      val intent = Intent(context, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      return PendingIntent.getActivity(
        context,
        0,
        intent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }

    fun buildNotification(context: Context, title: String, percent: Int): Notification {
      ensureChannel(context)
      val builder = NotificationCompat.Builder(context, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_download)
        .setContentTitle(title)
        .setContentText(
          if (percent in 0..100) "Downloading… $percent%" else "Downloading…",
        )
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setContentIntent(openAppIntent(context))
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      if (percent in 0..100) {
        builder.setProgress(100, percent, false)
      } else {
        builder.setProgress(0, 0, true)
      }
      return builder.build()
    }

    fun start(context: Context, title: String, percent: Int) {
      val intent = Intent(context, DownloadService::class.java).apply {
        putExtra(EXTRA_TITLE, title)
        putExtra(EXTRA_PERCENT, percent)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
    }

    fun update(context: Context, title: String, percent: Int) {
      // Re-posting the same id updates the foreground notification in
      // place; cheaper than restarting the service for every percent.
      ensureChannel(context)
      val manager =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      manager.notify(NOTIFICATION_ID, buildNotification(context, title, percent))
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, DownloadService::class.java))
    }

    fun notifyDone(context: Context, title: String, success: Boolean) {
      ensureChannel(context)
      val manager =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      val notification = NotificationCompat.Builder(context, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_download)
        .setContentTitle(title)
        .setContentText(
          if (success) "Download complete — in Download/MovieBox"
          else "Download stopped — open MovieBox to retry",
        )
        .setAutoCancel(true)
        .setContentIntent(openAppIntent(context))
        .build()
      manager.notify(DONE_NOTIFICATION_ID, notification)
    }
  }
}
