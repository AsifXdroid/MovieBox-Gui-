package com.moviebox.gui

import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import java.io.File

@OptIn(UnstableApi::class)
class PlayerActivity : AppCompatActivity() {

  companion object {
    const val EXTRA_URL = "extra_url"
    const val EXTRA_PROXY_URL = "extra_proxy_url"
    const val EXTRA_TITLE = "extra_title"
    const val EXTRA_SUBTITLE_URL = "extra_subtitle_url"
    const val EXTRA_HEADERS = "extra_headers"
    const val EXTRA_IS_LOCAL = "extra_is_local"
    private const val STATE_POSITION = "state_position"
    private const val STATE_PLAY_WHEN_READY = "state_play_when_ready"
  }

  private var exoPlayer: ExoPlayer? = null
  private lateinit var playerView: PlayerView
  private lateinit var topBar: LinearLayout
  private lateinit var speedBtn: TextView
  private lateinit var aspectBtn: TextView
  private lateinit var errorBox: LinearLayout
  private lateinit var errorText: TextView

  private var streamUrl: String = ""
  private var proxyUrl: String = ""
  private var videoTitle: String = "MovieBox"
  private var subtitleUrl: String? = null
  private var headerPairs: ArrayList<String> = arrayListOf()
  private var isLocal: Boolean = false

  private var savedPosition: Long = 0L
  private var playWhenReady: Boolean = true
  private var retriedWithProxy: Boolean = false

  private val speeds = floatArrayOf(1.0f, 1.25f, 1.5f, 2.0f, 0.75f)
  private var speedIndex = 0
  private val resizeModes = intArrayOf(
    AspectRatioFrameLayout.RESIZE_MODE_FIT,
    AspectRatioFrameLayout.RESIZE_MODE_ZOOM,
    AspectRatioFrameLayout.RESIZE_MODE_FILL,
  )
  private val resizeLabels = arrayOf("Fit", "Zoom", "Fill")
  private var resizeIndex = 0

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    WindowCompat.setDecorFitsSystemWindows(window, false)

    streamUrl = intent.getStringExtra(EXTRA_URL).orEmpty()
    proxyUrl = intent.getStringExtra(EXTRA_PROXY_URL).orEmpty()
    videoTitle = intent.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() } ?: "MovieBox"
    subtitleUrl = intent.getStringExtra(EXTRA_SUBTITLE_URL)?.takeIf { it.isNotBlank() }
    headerPairs = intent.getStringArrayListExtra(EXTRA_HEADERS) ?: arrayListOf()
    isLocal = intent.getBooleanExtra(EXTRA_IS_LOCAL, false)

    if (savedInstanceState != null) {
      savedPosition = savedInstanceState.getLong(STATE_POSITION, 0L)
      playWhenReady = savedInstanceState.getBoolean(STATE_PLAY_WHEN_READY, true)
    }

    buildUi()
    hideSystemBars()
  }

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

  private fun pillDrawable(fillColor: Int, strokeColor: Int = 0x33FFFFFF): GradientDrawable {
    return GradientDrawable().apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dp(999).toFloat()
      setColor(fillColor)
      setStroke(dp(1), strokeColor)
    }
  }

  private fun buildUi() {
    val root = FrameLayout(this).apply {
      setBackgroundColor(Color.BLACK)
    }

    playerView = PlayerView(this).apply {
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT,
      )
      resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
      useController = true
      controllerShowTimeoutMs = 3500
      setShowRewindButton(true)
      setShowFastForwardButton(true)
      setShowSubtitleButton(true)
      setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
      setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { visibility ->
        topBar.visibility = if (visibility == View.VISIBLE || errorBox.visibility == View.VISIBLE) {
          View.VISIBLE
        } else {
          View.GONE
        }
      })
    }
    root.addView(playerView)

    // Top overlay bar: Back, Title, Speed, Aspect Ratio, External fallback
    topBar = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(14), dp(28), dp(14), dp(12))
      background = GradientDrawable(
        GradientDrawable.Orientation.TOP_BOTTOM,
        intArrayOf(0xCC08090A.toInt(), 0x0008090A),
      )
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.TOP,
      )
    }

    val backBtn = TextView(this).apply {
      text = "←"
      setTextColor(Color.WHITE)
      textSize = 15f
      typeface = Typeface.DEFAULT_BOLD
      background = pillDrawable(0x8814161A.toInt())
      setPadding(dp(13), dp(6), dp(13), dp(6))
      setOnClickListener { finish() }
    }

    val titleView = TextView(this).apply {
      text = videoTitle
      setTextColor(Color.WHITE)
      textSize = 13f
      typeface = Typeface.DEFAULT_BOLD
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      setPadding(dp(10), 0, dp(8), 0)
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }

    speedBtn = TextView(this).apply {
      text = "1x"
      setTextColor(0xFFE4E4E7.toInt())
      textSize = 11f
      typeface = Typeface.MONOSPACE
      background = pillDrawable(0x8814161A.toInt())
      setPadding(dp(10), dp(6), dp(10), dp(6))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply { marginEnd = dp(6) }
      setOnClickListener {
        speedIndex = (speedIndex + 1) % speeds.size
        val spd = speeds[speedIndex]
        exoPlayer?.setPlaybackSpeed(spd)
        text = if (spd == 1.0f) "1x" else "${spd}x"
      }
    }

    aspectBtn = TextView(this).apply {
      text = "Fit"
      setTextColor(0xFFE4E4E7.toInt())
      textSize = 11f
      typeface = Typeface.DEFAULT_BOLD
      background = pillDrawable(0x8814161A.toInt())
      setPadding(dp(10), dp(6), dp(10), dp(6))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply { marginEnd = dp(6) }
      setOnClickListener {
        resizeIndex = (resizeIndex + 1) % resizeModes.size
        playerView.resizeMode = resizeModes[resizeIndex]
        text = resizeLabels[resizeIndex]
      }
    }

    val externalBtn = TextView(this).apply {
      text = "MX / VLC ↗"
      setTextColor(0xFFE4E4E7.toInt())
      textSize = 11f
      typeface = Typeface.DEFAULT_BOLD
      background = pillDrawable(0x8814161A.toInt())
      setPadding(dp(10), dp(6), dp(10), dp(6))
      setOnClickListener { openInExternalChooser() }
    }

    topBar.addView(backBtn)
    topBar.addView(titleView)
    topBar.addView(speedBtn)
    topBar.addView(aspectBtn)
    topBar.addView(externalBtn)
    root.addView(topBar)

    // Non-crashing error recovery overlay
    errorBox = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      visibility = View.GONE
      setPadding(dp(24), dp(20), dp(24), dp(20))
      background = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = dp(20).toFloat()
        setColor(0xE6111216.toInt())
        setStroke(dp(1), 0x33FFFFFF)
      }
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.WRAP_CONTENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.CENTER,
      ).apply {
        marginStart = dp(24)
        marginEnd = dp(24)
      }
    }

    errorText = TextView(this).apply {
      setTextColor(Color.WHITE)
      textSize = 13f
      gravity = Gravity.CENTER
      setPadding(0, 0, 0, dp(14))
    }

    val btnRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
    }

    val retryBtn = TextView(this).apply {
      text = "Retry"
      setTextColor(0xFF08090A.toInt())
      textSize = 12f
      typeface = Typeface.DEFAULT_BOLD
      background = pillDrawable(Color.WHITE, Color.WHITE)
      setPadding(dp(16), dp(8), dp(16), dp(8))
      setOnClickListener {
        errorBox.visibility = View.GONE
        exoPlayer?.prepare()
        exoPlayer?.play()
      }
    }

    val fallbackBtn = TextView(this).apply {
      text = "Open in MX / VLC"
      setTextColor(Color.WHITE)
      textSize = 12f
      typeface = Typeface.DEFAULT_BOLD
      background = pillDrawable(0x33FFFFFF)
      setPadding(dp(16), dp(8), dp(16), dp(8))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply { marginStart = dp(10) }
      setOnClickListener { openInExternalChooser() }
    }

    btnRow.addView(retryBtn)
    btnRow.addView(fallbackBtn)
    errorBox.addView(errorText)
    errorBox.addView(btnRow)
    root.addView(errorBox)

    setContentView(root)
  }

  private fun hideSystemBars() {
    val controller = WindowInsetsControllerCompat(window, window.decorView)
    controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    controller.hide(WindowInsetsCompat.Type.systemBars())
  }

  private fun buildHeaderMap(): Pair<String, Map<String, String>> {
    // Non-Mozilla default UA avoids HTTP 428 anti-browser checks on MovieBox resource CDNs
    var userAgent = "ExoPlayer/1.5.1 (Linux; Android 14)"
    val map = LinkedHashMap<String, String>()
    var i = 0
    while (i + 1 < headerPairs.size) {
      val k = headerPairs[i]
      val v = headerPairs[i + 1]
      if (k.equals("user-agent", ignoreCase = true)) {
        userAgent = v
      } else {
        map[k] = v
      }
      i += 2
    }
    return userAgent to map
  }

  private fun buildMediaItem(url: String): MediaItem {
    val mediaUri = if (isLocal) {
      FileProvider.getUriForFile(this, "${packageName}.fileprovider", File(url))
    } else {
      Uri.parse(url)
    }

    val itemBuilder = MediaItem.Builder().setUri(mediaUri)
    val cleanUrl = url.substringBefore('?').lowercase()
    when {
      cleanUrl.endsWith(".mpd") -> itemBuilder.setMimeType(MimeTypes.APPLICATION_MPD)
      cleanUrl.endsWith(".m3u8") -> itemBuilder.setMimeType(MimeTypes.APPLICATION_M3U8)
    }

    subtitleUrl?.let { sub ->
      val subLower = sub.substringBefore('?').lowercase()
      val subMime = if (subLower.endsWith(".srt")) MimeTypes.APPLICATION_SUBRIP else MimeTypes.TEXT_VTT
      val subConfig = MediaItem.SubtitleConfiguration.Builder(Uri.parse(sub))
        .setMimeType(subMime)
        .setLanguage("en")
        .setSelectionFlags(C.SELECTION_FLAG_DEFAULT)
        .build()
      itemBuilder.setSubtitleConfigurations(listOf(subConfig))
    }

    return itemBuilder.build()
  }

  private fun initializePlayer() {
    if (exoPlayer != null || streamUrl.isBlank()) return

    val (userAgent, headerMap) = buildHeaderMap()

    val httpFactory = DefaultHttpDataSource.Factory()
      .setUserAgent(userAgent)
      .setAllowCrossProtocolRedirects(true)
      .setConnectTimeoutMs(15_000)
      .setReadTimeoutMs(25_000)
    if (headerMap.isNotEmpty()) {
      httpFactory.setDefaultRequestProperties(headerMap)
    }

    val dataSourceFactory = DefaultDataSource.Factory(this, httpFactory)

    val loadControl = DefaultLoadControl.Builder()
      .setBufferDurationsMs(15_000, 45_000, 2_500, 5_000)
      .setTargetBufferBytes(48 * 1024 * 1024)
      .setPrioritizeTimeOverSizeThresholds(false)
      .build()

    val renderersFactory = DefaultRenderersFactory(this)
      .setEnableDecoderFallback(true)

    val trackSelector = DefaultTrackSelector(this).apply {
      setParameters(buildUponParameters().setPreferredAudioLanguage("en"))
    }

    val audioAttributes = AudioAttributes.Builder()
      .setUsage(C.USAGE_MEDIA)
      .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
      .build()

    val player = ExoPlayer.Builder(this, renderersFactory)
      .setTrackSelector(trackSelector)
      .setMediaSourceFactory(DefaultMediaSourceFactory(dataSourceFactory))
      .setLoadControl(loadControl)
      .setSeekBackIncrementMs(10_000)
      .setSeekForwardIncrementMs(10_000)
      .setAudioAttributes(audioAttributes, true)
      .setHandleAudioBecomingNoisy(true)
      .setWakeMode(C.WAKE_MODE_NETWORK)
      .build()

    player.addListener(object : Player.Listener {
      override fun onPlayerError(error: PlaybackException) {
        if (!retriedWithProxy && !isLocal && proxyUrl.isNotBlank() && proxyUrl != streamUrl) {
          retriedWithProxy = true
          player.setMediaItem(buildMediaItem(proxyUrl))
          player.prepare()
          player.play()
          return
        }
        errorText.text = "Playback error (${error.errorCodeName}).\nTry Retry or open in MX Player / VLC."
        errorBox.visibility = View.VISIBLE
        topBar.visibility = View.VISIBLE
      }
    })

    player.setMediaItem(buildMediaItem(streamUrl))
    if (savedPosition > 0L) {
      player.seekTo(savedPosition)
    }
    player.playWhenReady = playWhenReady
    player.prepare()

    playerView.player = player
    exoPlayer = player
  }

  private fun releasePlayer() {
    exoPlayer?.let { p ->
      savedPosition = p.currentPosition.coerceAtLeast(0L)
      playWhenReady = p.playWhenReady
      p.release()
    }
    playerView.player = null
    exoPlayer = null
  }

  private fun openInExternalChooser() {
    releasePlayer()
    val fallbackUrl = if (!isLocal && proxyUrl.isNotBlank()) proxyUrl else streamUrl
    val mediaUri = if (isLocal) {
      FileProvider.getUriForFile(this, "${packageName}.fileprovider", File(streamUrl))
    } else {
      Uri.parse(fallbackUrl)
    }
    val viewIntent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(mediaUri, "video/*")
      putExtra("title", videoTitle)
      putExtra("decode_mode", 1)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      if (isLocal) addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      if (headerPairs.isNotEmpty()) putExtra("headers", headerPairs.toTypedArray())
      subtitleUrl?.let { sub ->
        val subUri = Uri.parse(sub)
        putExtra("subs", arrayOf(subUri))
        putExtra("subs.enable", arrayOf(subUri))
        putExtra("subtitles_location", sub)
      }
    }
    val chooser = Intent.createChooser(viewIntent, "Play $videoTitle")
    startActivity(chooser)
    finish()
  }

  override fun onStart() {
    super.onStart()
    initializePlayer()
  }

  override fun onResume() {
    super.onResume()
    hideSystemBars()
    if (exoPlayer == null) initializePlayer()
  }

  override fun onStop() {
    super.onStop()
    releasePlayer()
  }

  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    exoPlayer?.let {
      savedPosition = it.currentPosition.coerceAtLeast(0L)
      playWhenReady = it.playWhenReady
    }
    outState.putLong(STATE_POSITION, savedPosition)
    outState.putBoolean(STATE_PLAY_WHEN_READY, playWhenReady)
  }
}
