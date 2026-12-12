package com.moviebox.gui

import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.media.AudioManager
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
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
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.CaptionStyleCompat
import androidx.media3.ui.PlayerView
import java.io.File
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt

@OptIn(UnstableApi::class)
class PlayerActivity : AppCompatActivity() {

  companion object {
    const val EXTRA_URL = "extra_url"
    const val EXTRA_PROXY_URL = "extra_proxy_url"
    const val EXTRA_TITLE = "extra_title"
    const val EXTRA_SUBTITLE_URL = "extra_subtitle_url"
    const val EXTRA_HEADERS = "extra_headers"
    const val EXTRA_IS_LOCAL = "extra_is_local"
    const val EXTRA_RESUME_SECONDS = "extra_resume_seconds"
    const val EXTRA_NEXT_SEASON = "extra_next_season"
    const val EXTRA_NEXT_EPISODE = "extra_next_episode"
    const val EXTRA_PREV_SEASON = "extra_prev_season"
    const val EXTRA_PREV_EPISODE = "extra_prev_episode"
    const val EXTRA_AUTO_NEXT = "extra_auto_next"
    const val EXTRA_CAPTION_THEME = "extra_caption_theme"
    const val EXTRA_CAPTIONS_ENABLED = "extra_captions_enabled"
    const val EXTRA_CAPTION_SIZE = "extra_caption_size"
    const val EXTRA_SPEED = "extra_speed"
    const val EXTRA_BRIGHTNESS = "extra_brightness"
    const val EXTRA_VOLUME = "extra_volume"
    const val EXTRA_QUALITY = "extra_quality"
    const val EXTRA_QUALITY_OPTIONS = "extra_quality_options"

    // Shared state polled by the frontend via PlayerPlugin.getPlayerState.
    @Volatile var lastPositionSeconds: Long = 0
    // Real media length from ExoPlayer (0 = unknown yet). The frontend
    // saves this with progress; without it Continue Watching can never
    // fill, because the shelf needs a known duration.
    @Volatile var lastDurationSeconds: Long = 0
    @Volatile var nextRequested: Boolean = false
    @Volatile var prevRequested: Boolean = false
    @Volatile var ended: Boolean = false
    // True once the player activity is destroyed (user backed out, or
    // next/prev was requested). Without this the frontend could not tell
    // "player closed" from "still playing" — a torrent kept downloading
    // after backing out, and polling ran forever.
    @Volatile var closed: Boolean = false
    // True while the "Up next in 10s" countdown is running. The frontend
    // must keep polling through it: treating `ended` as terminal stopped
    // polling before the countdown fired nextRequested, so auto-next
    // never started the next episode.
    @Volatile var autoNextPending: Boolean = false

    fun resetState() {
      lastPositionSeconds = 0
      lastDurationSeconds = 0
      nextRequested = false
      prevRequested = false
      ended = false
      closed = false
      autoNextPending = false
    }

    private const val STATE_POSITION = "state_position"
    private const val STATE_PLAY_WHEN_READY = "state_play_when_ready"
  }

  private var exoPlayer: ExoPlayer? = null
  private lateinit var playerView: PlayerView
  private lateinit var topBar: LinearLayout
  private lateinit var titleView: TextView
  private lateinit var episodeBar: LinearLayout
  private lateinit var prevEpBtn: TextView
  private lateinit var nextEpBtn: TextView
  private lateinit var settingsBtn: TextView
  private lateinit var settingsSheet: ScrollView
  private lateinit var errorBox: LinearLayout
  private lateinit var errorText: TextView

  // MX Player-style vertical gesture HUD + double-tap seek HUD
  private lateinit var gestureHud: LinearLayout
  private lateinit var gestureIcon: ImageView
  private lateinit var gestureFillView: View
  private lateinit var gestureTrackLayout: FrameLayout
  private lateinit var gesturePctText: TextView
  private lateinit var seekHud: TextView

  private lateinit var audioManager: AudioManager

  private var streamUrl: String = ""
  private var proxyUrl: String = ""
  private var videoTitle: String = "MovieBox"
  private var subtitleUrl: String? = null
  private var headerPairs: ArrayList<String> = arrayListOf()
  private var isLocal: Boolean = false

  private var savedPosition: Long = 0L
  private var savedPlayWhenReady: Boolean = true
  private var retriedWithProxy: Boolean = false
  // One plain-words notice per playback when the file HAS audio but no
  // decoder can play it (silent video otherwise looks like a bug).
  private var audioNoticeShown: Boolean = false
  private var trackSelector: DefaultTrackSelector? = null

  private val speeds = floatArrayOf(0.75f, 1.0f, 1.25f, 1.5f, 2.0f)
  private var speedIndex = 1

  private val aspectModes = intArrayOf(
    AspectRatioFrameLayout.RESIZE_MODE_FIT,
    AspectRatioFrameLayout.RESIZE_MODE_ZOOM,
    AspectRatioFrameLayout.RESIZE_MODE_FILL,
  )
  private val aspectLabels = arrayOf("Fit", "Zoom", "Fill")
  private var aspectIndex = 0

  private var captionsEnabled = true
  private var captionSizePct = 100
  private var captionTheme = "default"
  private var qualityPref = "auto"
  private val qualities = arrayOf("auto", "1080p", "720p", "480p", "360p")
  private val qualityLabels = arrayOf("Auto", "1080p", "720p", "480p", "360p")

  private var brightnessPref: Float = -1f // -1 = system default
  private var volumePref: Float = 1.0f

  private data class QualityOption(
    val label: String,
    val url: String,
    val proxyUrl: String,
    val headers: ArrayList<String>,
    val isLocal: Boolean,
    val isPreview: Boolean = false,
  )
  private val releaseQualities = mutableListOf<QualityOption>()
  private var qualityRow: LinearLayout? = null
  private var audioRow: LinearLayout? = null
  private var lastTracks: Tracks? = null
  private var detectedTrackHeights: List<Int> = emptyList()

  private var nextSeason: Int = -1
  private var nextEpisode: Int = -1
  private var prevSeason: Int = -1
  private var prevEpisode: Int = -1
  private var autoNext: Boolean = true
  private var nextOverlay: LinearLayout? = null
  private var nextOverlayTitle: TextView? = null
  private var nextCountdown = 10
  private val uiHandler = Handler(Looper.getMainLooper())
  private var nextTimerRunnable: Runnable? = null
  private var positionPollRunnable: Runnable? = null
  private val hideGestureHudRunnable = Runnable { gestureHud.visibility = View.GONE }
  private val hideSeekHudRunnable = Runnable { seekHud.visibility = View.GONE }

  // Pill groups inside Settings so active selections update cleanly
  private val qualityPills = mutableListOf<Pair<String, TextView>>()
  private val speedPills = mutableListOf<Pair<Int, TextView>>()
  private val aspectPills = mutableListOf<Pair<Int, TextView>>()
  private val captionTogglePills = mutableListOf<Pair<Boolean, TextView>>()
  private val captionThemePills = mutableListOf<Pair<String, TextView>>()

  private fun dp(v: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

  /**
   * True transparent Liquid Glass surface inspired by liquidglassdesign.com:
   * diagonal specular highlight + subtle frosted dark body + 1dp luminous rim.
   */
  private fun glassSurfaceDrawable(
    radiusDp: Int,
    active: Boolean = false,
    elevated: Boolean = false,
  ): LayerDrawable {
    val radius = dp(radiusDp).toFloat()
    val baseFill = GradientDrawable(
      GradientDrawable.Orientation.TL_BR,
      when {
        active -> intArrayOf(0xD8FFFFFF.toInt(), 0xB8DDE8FF.toInt())
        elevated -> intArrayOf(0xB8182030.toInt(), 0xA60B0F18.toInt())
        else -> intArrayOf(0x661C2434.toInt(), 0x4D0A0E16.toInt())
      }
    ).apply {
      cornerRadius = radius
      setStroke(
        dp(1),
        when {
          active -> 0xEEFFFFFF.toInt()
          elevated -> 0x52FFFFFF
          else -> 0x46FFFFFF
        }
      )
    }

    val specularSheen = GradientDrawable(
      GradientDrawable.Orientation.TOP_BOTTOM,
      if (active) {
        intArrayOf(0x44FFFFFF, 0x00FFFFFF)
      } else {
        intArrayOf(0x28FFFFFF, 0x04FFFFFF, 0x00000000)
      }
    ).apply {
      cornerRadius = radius
    }

    return LayerDrawable(arrayOf(baseFill, specularSheen))
  }

  private fun styleGlassPill(tv: TextView, active: Boolean) {
    tv.background = glassSurfaceDrawable(999, active = active)
    tv.setTextColor(if (active) Color.parseColor("#0B1018") else Color.parseColor("#F3F6FC"))
    tv.setTypeface(null, if (active) Typeface.BOLD else Typeface.NORMAL)
  }

  private fun makeGlassButton(label: String, onClick: () -> Unit): TextView {
    return TextView(this).apply {
      text = label
      textSize = 12.5f
      setTextColor(Color.parseColor("#F5F8FF"))
      setTypeface(null, Typeface.BOLD)
      gravity = Gravity.CENTER
      setPadding(dp(13), dp(7), dp(13), dp(7))
      background = glassSurfaceDrawable(999)
      setShadowLayer(4f, 0f, 1f, 0x66000000)
      setOnClickListener { onClick() }
    }
  }

  private fun makeIconGlassButton(label: String, sizeDp: Int = 40, onClick: () -> Unit): TextView {
    return TextView(this).apply {
      text = label
      textSize = 16f
      setTextColor(Color.WHITE)
      setTypeface(null, Typeface.BOLD)
      gravity = Gravity.CENTER
      background = glassSurfaceDrawable(999)
      layoutParams = LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp))
      setOnClickListener { onClick() }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    // Always start and stay locked to landscape for built-in video playback.
    requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    hideSystemBars()

    audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager

    resetState()
    readIntent(intent)
    if (savedInstanceState != null) {
      savedPosition = savedInstanceState.getLong(STATE_POSITION, savedPosition)
      savedPlayWhenReady = savedInstanceState.getBoolean(STATE_PLAY_WHEN_READY, true)
    }

    val root = FrameLayout(this).apply {
      setBackgroundColor(Color.BLACK)
    }

    playerView = PlayerView(this).apply {
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT,
      )
      useController = true
      controllerAutoShow = true
      controllerShowTimeoutMs = 3500
      setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
      setShowNextButton(false)
      setShowPreviousButton(false)
      setShowFastForwardButton(true)
      setShowRewindButton(true)
      setShowSubtitleButton(false)
      resizeMode = aspectModes[aspectIndex]
    }
    root.addView(playerView)

    playerView.findViewById<View>(androidx.media3.ui.R.id.exo_settings)?.visibility = View.GONE
    playerView.findViewById<View>(androidx.media3.ui.R.id.exo_fullscreen)?.visibility = View.GONE

    // Shift ExoPlayer's progress bar (exo_progress) AND bottom bar (exo_bottom_bar) up
    // cleanly so there is zero overlap between the scrubber, timestamps, and episodeBar.
    playerView.findViewById<View>(androidx.media3.ui.R.id.exo_progress)?.let { progress ->
      (progress.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
        lp.bottomMargin = dp(112)
        lp.leftMargin = dp(20)
        lp.rightMargin = dp(20)
        progress.layoutParams = lp
      }
    }
    playerView.findViewById<View>(androidx.media3.ui.R.id.exo_bottom_bar)?.let { bar ->
      (bar.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
        lp.bottomMargin = dp(64)
        lp.leftMargin = dp(18)
        lp.rightMargin = dp(18)
        bar.layoutParams = lp
      }
      bar.background = null
      bar.setPadding(dp(4), 0, dp(4), 0)
    }

    // --- Top Bar (Back + Title + Settings ⚙) ---
    topBar = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(16), dp(14), dp(16), dp(10))
      background = GradientDrawable(
        GradientDrawable.Orientation.TOP_BOTTOM,
        intArrayOf(0xAA000000.toInt(), 0x33000000, 0x00000000)
      )
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.TOP,
      )
    }

    val backBtn = makeIconGlassButton("←") { finish() }

    titleView = TextView(this).apply {
      text = videoTitle
      textSize = 15f
      setTypeface(null, Typeface.BOLD)
      setTextColor(Color.WHITE)
      setShadowLayer(6f, 0f, 1f, 0x88000000.toInt())
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      setPadding(dp(12), 0, dp(12), 0)
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }

    settingsBtn = makeIconGlassButton("⚙") {
      toggleSettingsSheet()
    }

    topBar.addView(backBtn)
    topBar.addView(titleView)
    topBar.addView(settingsBtn)
    root.addView(topBar)

    // --- Episode Bar BELOW ExoPlayer's progress bar ---
    episodeBar = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(18), dp(6), dp(18), dp(12))
      background = GradientDrawable(
        GradientDrawable.Orientation.BOTTOM_TOP,
        intArrayOf(0xB0000000.toInt(), 0x44000000, 0x00000000)
      )
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.BOTTOM,
      )
    }

    prevEpBtn = makeGlassButton("⏮  Prev Ep") { requestPrevEpisode() }

    val episodeSpacer = View(this).apply {
      layoutParams = LinearLayout.LayoutParams(0, 1, 1f)
    }

    nextEpBtn = makeGlassButton("Next Ep  ⏭") { requestNextEpisode() }

    episodeBar.addView(prevEpBtn)
    episodeBar.addView(episodeSpacer)
    episodeBar.addView(nextEpBtn)
    root.addView(episodeBar)
    refreshEpisodeUi()

    // --- Floating Liquid Glass Settings Panel (Quality, Captions, Speed, Aspect) ---
    settingsSheet = buildSettingsSheet()
    root.addView(settingsSheet)

    // --- MX Player-style Vertical Brightness / Volume Swipe HUD ---
    gestureHud = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      setPadding(dp(14), dp(14), dp(14), dp(14))
      background = glassSurfaceDrawable(22, elevated = true)
      visibility = View.GONE
      // WRAP_CONTENT: the old fixed 186dp was shorter than icon +
      // track + margins + percentage, clipping the % text at the
      // bottom of both the volume and brightness pills.
      layoutParams = FrameLayout.LayoutParams(
        dp(58),
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.CENTER,
      )
    }

    gestureIcon = ImageView(this).apply {
      setImageResource(R.drawable.ic_brightness)
      layoutParams = LinearLayout.LayoutParams(dp(26), dp(26))
    }

    gestureTrackLayout = FrameLayout(this).apply {
      layoutParams = LinearLayout.LayoutParams(dp(8), dp(104)).apply {
        topMargin = dp(10)
        bottomMargin = dp(10)
      }
      background = GradientDrawable().apply {
        cornerRadius = dp(999).toFloat()
        setColor(0x36FFFFFF)
      }
    }

    gestureFillView = View(this).apply {
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        dp(52),
        Gravity.BOTTOM,
      )
      background = GradientDrawable().apply {
        cornerRadius = dp(999).toFloat()
        setColor(0xF0FFFFFF.toInt())
      }
    }
    gestureTrackLayout.addView(gestureFillView)

    gesturePctText = TextView(this).apply {
      text = "50%"
      textSize = 11f
      setTypeface(null, Typeface.BOLD)
      setTextColor(Color.parseColor("#E6ECF8"))
      gravity = Gravity.CENTER
      includeFontPadding = false
      setPadding(0, dp(2), 0, dp(2))
    }

    gestureHud.addView(gestureIcon)
    gestureHud.addView(gestureTrackLayout)
    gestureHud.addView(gesturePctText)
    root.addView(gestureHud)

    // --- Double-Tap Seek Pill HUD ---
    seekHud = TextView(this).apply {
      text = "+10s ↻"
      textSize = 14f
      setTypeface(null, Typeface.BOLD)
      setTextColor(Color.WHITE)
      gravity = Gravity.CENTER
      setPadding(dp(18), dp(10), dp(18), dp(10))
      background = glassSurfaceDrawable(999, elevated = true)
      visibility = View.GONE
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.WRAP_CONTENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.CENTER,
      )
    }
    root.addView(seekHud)

    // --- Error Box ---
    errorBox = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      setPadding(dp(22), dp(18), dp(22), dp(18))
      background = glassSurfaceDrawable(22, elevated = true)
      visibility = View.GONE
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.WRAP_CONTENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.CENTER,
      )
    }
    errorText = TextView(this).apply {
      setTextColor(Color.WHITE)
      textSize = 14f
      gravity = Gravity.CENTER
      setPadding(0, 0, 0, dp(12))
    }
    val retryBtn = makeGlassButton("Retry") {
      errorBox.visibility = View.GONE
      initializePlayer()
    }
    errorBox.addView(errorText)
    errorBox.addView(retryBtn)
    root.addView(errorBox)

    // --- Next Episode Countdown Overlay (auto-next at video end) ---
    nextOverlay = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      setPadding(dp(22), dp(18), dp(22), dp(18))
      background = glassSurfaceDrawable(22, elevated = true)
      visibility = View.GONE
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.WRAP_CONTENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.BOTTOM or Gravity.END,
      ).apply {
        setMargins(0, 0, dp(24), dp(72))
      }
    }
    nextOverlayTitle = TextView(this).apply {
      setTextColor(Color.WHITE)
      textSize = 14f
      setTypeface(null, Typeface.BOLD)
      setPadding(0, 0, 0, dp(10))
    }
    val overlayBtns = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
    }
    val cancelNextBtn = makeGlassButton("Cancel") { cancelNextCountdown() }.apply {
      (layoutParams as? LinearLayout.LayoutParams)?.rightMargin = dp(8)
    }
    val playNowBtn = makeGlassButton("Play Next Now") { requestNextEpisode() }.apply {
      styleGlassPill(this, active = true)
      setPadding(dp(14), dp(8), dp(14), dp(8))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply { leftMargin = dp(8) }
    }
    overlayBtns.addView(cancelNextBtn)
    overlayBtns.addView(playNowBtn)
    nextOverlay?.addView(nextOverlayTitle)
    nextOverlay?.addView(overlayBtns)
    root.addView(nextOverlay)

    // Sync topBar + episodeBar with ExoPlayer controller visibility.
    playerView.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { visibility ->
      topBar.visibility = visibility
      episodeBar.visibility = visibility
      if (visibility != View.VISIBLE && settingsSheet.visibility == View.VISIBLE) {
        settingsSheet.visibility = View.GONE
        styleGlassPill(settingsBtn, active = false)
      }
    })

    // Attach MX Player-style gesture handler to playerView.
    attachGestureControls()

    setContentView(root)
    applyBrightness()
    initializePlayer()
  }

  private fun buildSettingsSheet(): ScrollView {
    val scroll = ScrollView(this).apply {
      visibility = View.GONE
      isVerticalScrollBarEnabled = false
      background = glassSurfaceDrawable(22, elevated = true)
      layoutParams = FrameLayout.LayoutParams(
        dp(320),
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.TOP or Gravity.END,
      ).apply {
        setMargins(dp(16), dp(60), dp(16), dp(124))
      }
    }

    val col = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(dp(14), dp(10), dp(14), dp(12))
    }

    // Header row
    val header = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(0, 0, 0, dp(4))
    }
    val headerTitle = TextView(this).apply {
      text = "Player Settings"
      textSize = 13.5f
      setTypeface(null, Typeface.BOLD)
      setTextColor(Color.WHITE)
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }
    val closeBtn = TextView(this).apply {
      text = "✕"
      textSize = 13f
      setTextColor(Color.parseColor("#CBD5E1"))
      setPadding(dp(8), dp(2), dp(4), dp(2))
      setOnClickListener { toggleSettingsSheet(forceClose = true) }
    }
    header.addView(headerTitle)
    header.addView(closeBtn)
    col.addView(header)

    fun addSectionLabel(title: String) {
      col.addView(TextView(this).apply {
        text = title.uppercase()
        textSize = 10f
        letterSpacing = 0.08f
        setTypeface(null, Typeface.BOLD)
        setTextColor(Color.parseColor("#94A3B8"))
        setPadding(0, dp(6), 0, dp(4))
      })
    }

    fun addPillRow(buildPills: (LinearLayout) -> Unit) {
      val hScroll = HorizontalScrollView(this).apply {
        isHorizontalScrollBarEnabled = false
      }
      val row = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
      }
      buildPills(row)
      hScroll.addView(row)
      col.addView(hScroll)
    }

    // 1. Video Quality
    addSectionLabel("Video Quality")
    addPillRow { row ->
      qualityRow = row
      rebuildQualityPills()
    }

    // 2. Audio — the file's actual tracks (Hindi/English/...), rebuilt
    // from Media3 track info; never invented languages.
    addSectionLabel("Audio")
    addPillRow { row ->
      audioRow = row
      rebuildAudioPills()
    }

    // 3. Captions (Off | Default | Yellow | Large — fits on one row so Aspect Ratio never clips)
    addSectionLabel("Captions")
    captionTogglePills.clear()
    captionThemePills.clear()
    addPillRow { row ->
      val offPill = makeSettingsPill("Off", !captionsEnabled) {
        if (captionsEnabled) {
          toggleCaptions()
        }
        refreshSettingsSelections()
      }
      captionTogglePills.add(false to offPill)
      row.addView(offPill)

      val themes = listOf("default" to "Default", "yellow" to "Yellow", "large" to "Large")
      themes.forEach { (key, label) ->
        val pill = makeSettingsPill(label, captionsEnabled && captionTheme == key) {
          if (!captionsEnabled) {
            toggleCaptions()
          }
          captionTheme = key
          applyCaptionStyle()
          refreshSettingsSelections()
        }
        captionThemePills.add(key to pill)
        row.addView(pill)
      }
    }

    // 4. Playback Speed
    addSectionLabel("Playback Speed")
    speedPills.clear()
    addPillRow { row ->
      speeds.forEachIndexed { idx, s ->
        val label = if (s == 1.0f) "1x" else "${s}x"
        val pill = makeSettingsPill(label, idx == speedIndex) {
          speedIndex = idx
          exoPlayer?.setPlaybackSpeed(speeds[speedIndex])
          refreshSettingsSelections()
        }
        speedPills.add(idx to pill)
        row.addView(pill)
      }
    }

    // 5. Aspect Ratio
    addSectionLabel("Aspect Ratio")
    aspectPills.clear()
    addPillRow { row ->
      aspectLabels.forEachIndexed { idx, label ->
        val pill = makeSettingsPill(label, idx == aspectIndex) {
          aspectIndex = idx
          playerView.resizeMode = aspectModes[aspectIndex]
          refreshSettingsSelections()
        }
        aspectPills.add(idx to pill)
        row.addView(pill)
      }
    }

    scroll.addView(col)
    return scroll
  }

  private fun makeSettingsPill(label: String, active: Boolean, onClick: () -> Unit): TextView {
    return TextView(this).apply {
      text = label
      textSize = 11.5f
      gravity = Gravity.CENTER
      setPadding(dp(11), dp(4), dp(11), dp(4))
      styleGlassPill(this, active)
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply { rightMargin = dp(6) }
      setOnClickListener { onClick() }
    }
  }


  private fun audioPrefs() =
    getSharedPreferences("moviebox_player", Context.MODE_PRIVATE)

  // Preferred audio language, persisted across files. Hindi by
  // default (user's preference); picking a track updates it.
  private fun preferredAudioLanguage(): String =
    audioPrefs().getString("pref_audio_language", "hi") ?: "hi"

  private fun audioTrackLabel(
    language: String?,
    label: String?,
    channelCount: Int,
    index: Int,
  ): String {
    val lang = language?.trim()?.lowercase()
    val base = when {
      !lang.isNullOrEmpty() && lang != "und" -> {
        val name = Locale(lang).getDisplayLanguage(Locale.ENGLISH)
        if (name.isNotBlank() && !name.equals(lang, ignoreCase = true)) {
          name.replaceFirstChar { it.uppercase() }
        } else {
          lang.uppercase()
        }
      }
      !label.isNullOrBlank() -> label.trim()
      else -> "Audio ${index + 1}"
    }
    val channels = when (channelCount) {
      1 -> "Mono"
      2 -> "Stereo"
      6 -> "5.1"
      8 -> "7.1"
      else -> if (channelCount > 0) "${channelCount}ch" else ""
    }
    return if (channels.isEmpty()) base else "$base · $channels"
  }

  private fun rebuildAudioPills() {
    val row = audioRow ?: return
    row.removeAllViews()
    val tracks = lastTracks
    data class Opt(
      val group: Tracks.Group,
      val index: Int,
      val label: String,
      val language: String?,
      val rawLabel: String?,
      val supported: Boolean,
      val selected: Boolean,
    )
    val options = mutableListOf<Opt>()
    if (tracks != null) {
      var n = 0
      for (group in tracks.groups) {
        if (group.type != C.TRACK_TYPE_AUDIO) continue
        for (i in 0 until group.length) {
          val format = group.getTrackFormat(i)
          options.add(
            Opt(
              group = group,
              index = i,
              label = audioTrackLabel(format.language, format.label, format.channelCount, n),
              language = format.language?.trim()?.lowercase(),
              rawLabel = format.label,
              supported = group.isTrackSupported(i),
              selected = group.isTrackSelected(i),
            ),
          )
          n += 1
        }
      }
    }
    if (options.isEmpty()) {
      val pill = makeSettingsPill(if (tracks == null) "Loading…" else "No audio tracks", false) {}
      pill.alpha = 0.55f
      row.addView(pill)
      return
    }
    // Disambiguate identical labels (e.g. two Hindi Stereo tracks).
    val counts = options.groupingBy { it.label }.eachCount()
    val seen = mutableMapOf<String, Int>()
    options.forEach { opt ->
      var label = opt.label
      if ((counts[label] ?: 0) > 1) {
        val k = (seen[label] ?: 0) + 1
        seen[label] = k
        label = "$label $k"
      }
      val pill = makeSettingsPill(label, opt.selected) {
        if (!opt.supported) {
          Toast.makeText(
            this,
            "This audio track isn't supported on this device",
            Toast.LENGTH_SHORT,
          ).show()
        } else if (!opt.selected) {
          selectAudioTrack(opt.group, opt.index, opt.language, opt.rawLabel, opt.label)
        }
      }
      if (!opt.supported) pill.alpha = 0.45f
      row.addView(pill)
    }
  }

  // Switch audio live (no restart) and remember the language so the
  // next file with that track auto-selects it.
  private fun selectAudioTrack(
    group: Tracks.Group,
    index: Int,
    language: String?,
    rawLabel: String?,
    displayLabel: String,
  ) {
    val selector = trackSelector ?: return
    val builder = selector.buildUponParameters()
      .setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, index))
    val lang = language?.takeIf { it.isNotEmpty() && it != "und" }
    if (lang != null) builder.setPreferredAudioLanguage(lang)
    if (!rawLabel.isNullOrBlank()) builder.setPreferredAudioLabels(arrayOf(rawLabel))
    selector.parameters = builder.build()
    audioPrefs().edit().apply {
      if (lang != null) putString("pref_audio_language", lang)
      if (!rawLabel.isNullOrBlank()) putString("pref_audio_label", rawLabel)
      apply()
    }
    showSeekFeedback("Audio: ${displayLabel.substringBefore(" ·")}")
  }

  private fun rebuildQualityPills() {
    val row = qualityRow ?: return
    row.removeAllViews()
    qualityPills.clear()

    if (releaseQualities.size > 1) {
      releaseQualities.forEach { opt ->
        // Full and preview streams share the same base quality ("1080p"),
        // so the active pill must match on URL, not label.
        val isActive = isPlayingOption(opt)
        val pill = makeSettingsPill(opt.label, isActive) {
          if (!isPlayingOption(opt)) {
            switchReleaseQuality(opt)
          }
        }
        // Key the pill by URL so refreshSettingsSelections can highlight
        // the playing option (label alone can't tell full vs preview apart).
        qualityPills.add(opt.url to pill)
        row.addView(pill)
      }
    } else if (detectedTrackHeights.size > 1) {
      val autoPill = makeSettingsPill("Auto", qualityPref == "auto") {
        qualityPref = "auto"
        applyQuality()
        refreshSettingsSelections()
      }
      qualityPills.add("auto" to autoPill)
      row.addView(autoPill)
      detectedTrackHeights.sortedDescending().forEach { h ->
        val key = "${h}p"
        val pill = makeSettingsPill(key, qualityPref.equals(key, ignoreCase = true)) {
          qualityPref = key
          applyQuality()
          refreshSettingsSelections()
        }
        qualityPills.add(key to pill)
        row.addView(pill)
      }
    } else if (detectedTrackHeights.size == 1) {
      val label = "${detectedTrackHeights[0]}p · Single Source"
      val pill = makeSettingsPill(label, true) {}
      qualityPills.add(label to pill)
      row.addView(pill)
    } else {
      qualities.forEachIndexed { idx, q ->
        val pill = makeSettingsPill(qualityLabels[idx], q.equals(qualityPref, ignoreCase = true)) {
          qualityPref = q
          applyQuality()
          refreshSettingsSelections()
        }
        qualityPills.add(q to pill)
        row.addView(pill)
      }
    }
  }

  // True when `opt` is the stream currently playing. Full and preview
  // streams share a base quality, so this matches on URL, not label.
  private fun isPlayingOption(opt: QualityOption): Boolean =
    (opt.url.isNotEmpty() && (opt.url == streamUrl || opt.url == proxyUrl)) ||
      (opt.proxyUrl.isNotEmpty() && (opt.proxyUrl == streamUrl || opt.proxyUrl == proxyUrl))

  private fun switchReleaseQuality(opt: QualityOption) {
    // Keep the bare quality ("1080p") so maxHeight parsing and saved prefs
    // keep working; the "(Preview)" tag lives on the pill label only.
    qualityPref = opt.label.removeSuffix(" (Preview)")
    savedPosition = exoPlayer?.currentPosition?.coerceAtLeast(0L) ?: savedPosition
    savedPlayWhenReady = exoPlayer?.playWhenReady ?: true
    streamUrl = opt.url
    proxyUrl = opt.proxyUrl
    headerPairs = ArrayList(opt.headers)
    isLocal = opt.isLocal
    retriedWithProxy = false
    refreshSettingsSelections()
    showSeekFeedback("Quality: ${opt.label}")
    initializePlayer()
  }

  private fun refreshSettingsSelections() {
    qualityPills.forEach { (q, tv) ->
      // Release-quality pills are keyed by URL (see rebuildQualityPills);
      // the other branches key by quality string ("auto", "720p", ...).
      val isSelected = q.equals(qualityPref, ignoreCase = true) ||
        q == streamUrl || q == proxyUrl ||
        (qualityPills.size == 1 && q.contains("Single Source"))
      styleGlassPill(tv, isSelected)
    }
    captionTogglePills.forEach { (en, tv) -> styleGlassPill(tv, en == captionsEnabled) }
    captionThemePills.forEach { (th, tv) -> styleGlassPill(tv, captionsEnabled && th == captionTheme) }
    speedPills.forEach { (idx, tv) -> styleGlassPill(tv, idx == speedIndex) }
    aspectPills.forEach { (idx, tv) -> styleGlassPill(tv, idx == aspectIndex) }
  }

  private fun toggleSettingsSheet(forceClose: Boolean = false) {
    val show = !forceClose && settingsSheet.visibility != View.VISIBLE
    if (show) {
      refreshSettingsSelections()
      settingsSheet.visibility = View.VISIBLE
      styleGlassPill(settingsBtn, active = true)
      playerView.showController()
    } else {
      settingsSheet.visibility = View.GONE
      styleGlassPill(settingsBtn, active = false)
    }
  }

  private fun attachGestureControls() {
    val touchSlop = ViewConfiguration.get(this).scaledTouchSlop
    var downX = 0f
    var downY = 0f
    var gestureMode = 0 // 0=none, 1=brightness(left), 2=volume(right)
    var startBrightness = 0.5f
    var startVolumeRatio = 0.5f

    val detector = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
      override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
        if (settingsSheet.visibility == View.VISIBLE) {
          toggleSettingsSheet(forceClose = true)
          return true
        }
        if (playerView.isControllerFullyVisible) {
          playerView.hideController()
        } else {
          playerView.showController()
        }
        return true
      }

      override fun onDoubleTap(e: MotionEvent): Boolean {
        val player = exoPlayer ?: return false
        val isRight = e.x >= (playerView.width / 2f)
        val deltaMs = if (isRight) 10_000L else -10_000L
        val dur = if (player.duration != C.TIME_UNSET) player.duration else Long.MAX_VALUE
        val target = (player.currentPosition + deltaMs).coerceIn(0L, dur)
        player.seekTo(target)
        showSeekFeedback(if (isRight) "+10s ↻" else "↺ -10s")
        return true
      }
    })

    playerView.setOnTouchListener { v, event ->
      detector.onTouchEvent(event)
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          downX = event.x
          downY = event.y
          gestureMode = 0
          startBrightness = if (brightnessPref in 0.02f..1f) brightnessPref else 0.5f
          val maxVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
          val curVol = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC)
          startVolumeRatio = curVol.toFloat() / maxVol.toFloat()
          true
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = event.x - downX
          val dy = downY - event.y // upward swipe => positive
          if (gestureMode == 0 && abs(dy) > touchSlop && abs(dy) > abs(dx)) {
            gestureMode = if (downX < (v.width / 2f)) 1 else 2
            if (settingsSheet.visibility == View.VISIBLE) {
              toggleSettingsSheet(forceClose = true)
            }
          }
          if (gestureMode != 0) {
            val span = (v.height * 0.6f).coerceAtLeast(dp(180).toFloat())
            val deltaRatio = dy / span
            if (gestureMode == 1) {
              val nextB = (startBrightness + deltaRatio).coerceIn(0.02f, 1f)
              brightnessPref = nextB
              applyBrightness()
              showGestureHud(isBrightness = true, nextB, isLeft = true)
            } else {
              val nextV = (startVolumeRatio + deltaRatio).coerceIn(0f, 1f)
              val maxVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
              val targetStreamVol = (nextV * maxVol).roundToInt().coerceIn(0, maxVol)
              audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, targetStreamVol, 0)
              showGestureHud(isBrightness = false, nextV, isLeft = false)
            }
          }
          true
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          if (gestureMode != 0) {
            uiHandler.removeCallbacks(hideGestureHudRunnable)
            uiHandler.postDelayed(hideGestureHudRunnable, 600)
          }
          gestureMode = 0
          true
        }
        else -> false
      }
    }
  }

  private fun showGestureHud(isBrightness: Boolean, ratio: Float, isLeft: Boolean) {
    uiHandler.removeCallbacks(hideGestureHudRunnable)
    val clamped = ratio.coerceIn(0f, 1f)
    gestureIcon.setImageResource(
      when {
        isBrightness -> R.drawable.ic_brightness
        clamped <= 0.01f -> R.drawable.ic_volume_off
        else -> R.drawable.ic_volume
      },
    )
    gesturePctText.text = "${(clamped * 100f).roundToInt()}%"
    val hudLp = gestureHud.layoutParams as FrameLayout.LayoutParams
    hudLp.gravity = Gravity.CENTER_VERTICAL or (if (isLeft) Gravity.START else Gravity.END)
    hudLp.leftMargin = if (isLeft) dp(48) else 0
    hudLp.rightMargin = if (isLeft) 0 else dp(48)
    gestureHud.layoutParams = hudLp
    val trackHeight = dp(104)
    val fillLp = gestureFillView.layoutParams as FrameLayout.LayoutParams
    fillLp.height = (trackHeight * clamped).roundToInt().coerceAtLeast(dp(4))
    gestureFillView.layoutParams = fillLp
    gestureHud.visibility = View.VISIBLE
  }

  private fun showSeekFeedback(label: String) {
    uiHandler.removeCallbacks(hideSeekHudRunnable)
    seekHud.text = label
    seekHud.visibility = View.VISIBLE
    uiHandler.postDelayed(hideSeekHudRunnable, 750)
  }

  private fun refreshEpisodeUi() {
    titleView.text = videoTitle
    val hasPrev = prevSeason > 0 && prevEpisode > 0
    prevEpBtn.text = if (hasPrev) {
      "⏮  Prev · S${prevSeason}E${prevEpisode}"
    } else {
      "⏮  Prev Ep"
    }
    prevEpBtn.isEnabled = hasPrev
    prevEpBtn.alpha = if (hasPrev) 1f else 0.35f

    val hasNext = nextSeason > 0 && nextEpisode > 0
    nextEpBtn.text = if (hasNext) {
      "Next · S${nextSeason}E${nextEpisode}  ⏭"
    } else {
      "Next Ep  ⏭"
    }
    nextEpBtn.isEnabled = hasNext
    nextEpBtn.alpha = if (hasNext) 1f else 0.35f
  }

  private fun readIntent(intent: Intent) {
    streamUrl = intent.getStringExtra(EXTRA_URL) ?: ""
    proxyUrl = intent.getStringExtra(EXTRA_PROXY_URL) ?: ""
    videoTitle = intent.getStringExtra(EXTRA_TITLE) ?: "MovieBox"
    subtitleUrl = intent.getStringExtra(EXTRA_SUBTITLE_URL)
    headerPairs = intent.getStringArrayListExtra(EXTRA_HEADERS) ?: arrayListOf()
    isLocal = intent.getBooleanExtra(EXTRA_IS_LOCAL, false)
    val resumeSec = intent.getLongExtra(EXTRA_RESUME_SECONDS, 0L)
    if (resumeSec > 0 && savedPosition == 0L) {
      savedPosition = resumeSec * 1000L
    }
    nextSeason = intent.getIntExtra(EXTRA_NEXT_SEASON, -1)
    nextEpisode = intent.getIntExtra(EXTRA_NEXT_EPISODE, -1)
    prevSeason = intent.getIntExtra(EXTRA_PREV_SEASON, -1)
    prevEpisode = intent.getIntExtra(EXTRA_PREV_EPISODE, -1)
    autoNext = intent.getBooleanExtra(EXTRA_AUTO_NEXT, true)
    captionTheme = intent.getStringExtra(EXTRA_CAPTION_THEME) ?: "default"
    captionsEnabled = intent.getBooleanExtra(EXTRA_CAPTIONS_ENABLED, true)
    captionSizePct = intent.getIntExtra(EXTRA_CAPTION_SIZE, 100).coerceIn(50, 200)
    val speedPref = intent.getFloatExtra(EXTRA_SPEED, 1f)
    speedIndex = speeds.indices.minByOrNull { kotlin.math.abs(speeds[it] - speedPref) } ?: 1
    brightnessPref = intent.getFloatExtra(EXTRA_BRIGHTNESS, -1f)
    val v = intent.getFloatExtra(EXTRA_VOLUME, -1f)
    if (v in 0f..1f) volumePref = v
    val q = intent.getStringExtra(EXTRA_QUALITY) ?: "auto"
    qualityPref = q

    releaseQualities.clear()
    detectedTrackHeights = emptyList()
    val qJson = intent.getStringExtra(EXTRA_QUALITY_OPTIONS)
    if (!qJson.isNullOrBlank()) {
      try {
        val arr = org.json.JSONArray(qJson)
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          val label = obj.optString("label", "").trim()
          val rUrl = obj.optString("url", "")
          val rProxy = obj.optString("proxyUrl", rUrl)
          val rLocal = obj.optBoolean("isLocal", false)
          // Fall back to deriving from the URL so old payloads without the
          // flag still work.
          val isPrev = obj.optBoolean(
            "isPreview",
            rUrl.lowercase().contains("/preview/") || rProxy.lowercase().contains("/preview/"),
          )
          val hArr = obj.optJSONArray("headers")
          val hList = arrayListOf<String>()
          if (hArr != null) {
            for (j in 0 until hArr.length()) {
              hList.add(hArr.optString(j, ""))
            }
          }
          if (label.isNotEmpty() && (rUrl.isNotBlank() || rProxy.isNotBlank())) {
            releaseQualities.add(QualityOption(label, rUrl, rProxy, hList, rLocal, isPrev))
          }
        }
      } catch (_: Exception) {
      }
    }
  }

  private fun applyBrightness(overrideOff: Boolean = false) {
    val lp = window.attributes
    lp.screenBrightness = if (!overrideOff && brightnessPref in 0.02f..1f) {
      brightnessPref
    } else {
      WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
    }
    window.attributes = lp
  }

  private fun applyCaptionStyle() {
    val sv = playerView.subtitleView ?: return
    val style = when (captionTheme) {
      "yellow" -> CaptionStyleCompat(
        Color.parseColor("#FDE047"),
        Color.parseColor("#88000000"),
        Color.TRANSPARENT,
        CaptionStyleCompat.EDGE_TYPE_OUTLINE,
        Color.BLACK,
        Typeface.DEFAULT_BOLD,
      )
      "large" -> CaptionStyleCompat(
        Color.WHITE,
        Color.parseColor("#AA000000"),
        Color.TRANSPARENT,
        CaptionStyleCompat.EDGE_TYPE_DROP_SHADOW,
        Color.BLACK,
        Typeface.DEFAULT_BOLD,
      )
      else -> CaptionStyleCompat(
        Color.WHITE,
        Color.parseColor("#77000000"),
        Color.TRANSPARENT,
        CaptionStyleCompat.EDGE_TYPE_DROP_SHADOW,
        Color.BLACK,
        Typeface.DEFAULT,
      )
    }
    sv.setStyle(style)
    val baseSize = if (captionTheme == "large") 0.068f else 0.0533f
    sv.setFractionalTextSize(baseSize * captionSizePct / 100f)
  }

  private fun toggleCaptions() {
    val selector = trackSelector ?: return
    captionsEnabled = !captionsEnabled
    selector.parameters = selector.buildUponParameters()
      .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, !captionsEnabled)
      .build()
  }

  private fun applyQuality() {
    if (releaseQualities.size > 1) return
    val selector = trackSelector ?: return
    val maxHeight = qualityPref.trim().lowercase().removeSuffix("p").toIntOrNull() ?: Int.MAX_VALUE
    val b = selector.buildUponParameters()
    if (maxHeight == Int.MAX_VALUE) {
      b.clearVideoSizeConstraints()
        .setExceedVideoConstraintsIfNecessary(true)
    } else {
      b.setMaxVideoSize(Int.MAX_VALUE, maxHeight)
        .setExceedVideoConstraintsIfNecessary(false)
    }
    selector.parameters = b.build()
  }

  private fun startPositionPolling() {
    stopPositionPolling()
    val r = object : Runnable {
      override fun run() {
        val p = exoPlayer
        if (p != null && p.playbackState != Player.STATE_IDLE) {
          lastPositionSeconds = (p.currentPosition / 1000L).coerceAtLeast(0L)
          val durMs = p.duration
          if (durMs != C.TIME_UNSET && durMs > 0L) {
            lastDurationSeconds = durMs / 1000L
          }
        }
        uiHandler.postDelayed(this, 1000L)
      }
    }
    positionPollRunnable = r
    uiHandler.postDelayed(r, 1000L)
  }

  private fun stopPositionPolling() {
    positionPollRunnable?.let { uiHandler.removeCallbacks(it) }
    positionPollRunnable = null
  }

  private fun startNextCountdown() {
    if (nextSeason <= 0 || nextEpisode <= 0) return
    cancelNextCountdown()
    autoNextPending = true
    nextCountdown = 10
    nextOverlay?.visibility = View.VISIBLE
    val tick = object : Runnable {
      override fun run() {
        if (nextCountdown <= 0) {
          requestNextEpisode()
          return
        }
        nextOverlayTitle?.text = "Up next: S${nextSeason}E${nextEpisode} in ${nextCountdown}s"
        nextCountdown -= 1
        uiHandler.postDelayed(this, 1000L)
      }
    }
    nextTimerRunnable = tick
    uiHandler.post(tick)
  }

  private fun cancelNextCountdown() {
    autoNextPending = false
    nextTimerRunnable?.let { uiHandler.removeCallbacks(it) }
    nextTimerRunnable = null
    nextOverlay?.visibility = View.GONE
  }

  private fun requestNextEpisode() {
    cancelNextCountdown()
    nextRequested = true
    finish()
  }

  private fun requestPrevEpisode() {
    cancelNextCountdown()
    prevRequested = true
    finish()
  }

  private fun buildHeadersMap(): Map<String, String> {
    val map = LinkedHashMap<String, String>()
    var i = 0
    while (i + 1 < headerPairs.size) {
      map[headerPairs[i]] = headerPairs[i + 1]
      i += 2
    }
    return map
  }

  private fun initializePlayer(useProxyFallback: Boolean = false) {
    releasePlayer()
    errorBox.visibility = View.GONE

    val activeUrl = if (useProxyFallback && proxyUrl.isNotBlank()) proxyUrl else streamUrl
    if (activeUrl.isBlank()) {
      showError("No stream URL provided")
      return
    }

    val mediaUri = if (isLocal) {
      val f = File(activeUrl)
      if (f.exists()) {
        FileProvider.getUriForFile(this, "${packageName}.fileprovider", f)
      } else {
        Uri.parse(activeUrl)
      }
    } else {
      Uri.parse(activeUrl)
    }

    val headersMap = if (useProxyFallback) emptyMap() else buildHeadersMap()
    val userAgent = headersMap.entries.firstOrNull { it.key.equals("user-agent", true) }?.value
      ?: "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"

    val httpFactory = DefaultHttpDataSource.Factory()
      .setUserAgent(userAgent)
      .setAllowCrossProtocolRedirects(true)
      .setConnectTimeoutMs(15_000)
      .setReadTimeoutMs(25_000)
    if (headersMap.isNotEmpty()) {
      httpFactory.setDefaultRequestProperties(headersMap)
    }

    val dataSourceFactory = DefaultDataSource.Factory(this, httpFactory)

    val loadControl = DefaultLoadControl.Builder()
      .setBufferDurationsMs(15_000, 50_000, 2_000, 4_000)
      .setPrioritizeTimeOverSizeThresholds(true)
      .build()

    val renderersFactory = DefaultRenderersFactory(this)
      .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER)

    val prefAudioLabel = audioPrefs().getString("pref_audio_label", null)
    val selector = DefaultTrackSelector(this).apply {
      val builder = buildUponParameters()
        .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, !captionsEnabled)
        // Auto-select the remembered language (Hindi by default)
        // whenever the file has that track.
        .setPreferredAudioLanguage(preferredAudioLanguage())
      if (!prefAudioLabel.isNullOrBlank()) {
        builder.setPreferredAudioLabels(arrayOf(prefAudioLabel))
      }
      parameters = builder.build()
    }
    trackSelector = selector

    val player = ExoPlayer.Builder(this, renderersFactory)
      .setTrackSelector(selector)
      .setMediaSourceFactory(DefaultMediaSourceFactory(dataSourceFactory))
      .setLoadControl(loadControl)
      .build()

    val audioAttrs = AudioAttributes.Builder()
      .setUsage(C.USAGE_MEDIA)
      .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
      .build()
    player.setAudioAttributes(audioAttrs, true)
    player.setHandleAudioBecomingNoisy(true)
    player.volume = volumePref

    val itemBuilder = MediaItem.Builder().setUri(mediaUri)
    val sub = subtitleUrl
    if (!sub.isNullOrBlank()) {
      val subUri = if (sub.startsWith("/")) {
        val subFile = File(sub)
        if (subFile.exists()) {
          try {
            FileProvider.getUriForFile(this, "${packageName}.fileprovider", subFile)
          } catch (_: Exception) {
            null
          }
        } else {
          null
        }
      } else {
        Uri.parse(sub)
      }
      if (subUri != null) {
        val mime = when {
          sub.contains(".srt", ignoreCase = true) -> MimeTypes.APPLICATION_SUBRIP
          sub.contains(".ass", ignoreCase = true) || sub.contains(".ssa", ignoreCase = true) -> MimeTypes.TEXT_SSA
          else -> MimeTypes.TEXT_VTT
        }
        val subCfg = MediaItem.SubtitleConfiguration.Builder(subUri)
          .setMimeType(mime)
          .setLanguage("en")
          .setSelectionFlags(C.SELECTION_FLAG_DEFAULT)
          .build()
        itemBuilder.setSubtitleConfigurations(listOf(subCfg))
      }
    }

    player.setMediaItem(itemBuilder.build())
    player.playWhenReady = savedPlayWhenReady
    if (savedPosition > 0) {
      player.seekTo(savedPosition)
    }
    player.setPlaybackSpeed(speeds[speedIndex])
    applyQuality()
    applyCaptionStyle()

    player.addListener(object : Player.Listener {
      override fun onTracksChanged(tracks: Tracks) {
        lastTracks = tracks
        rebuildAudioPills()
        // Unsupported-audio notice: the file has audio tracks but none
        // of them can be decoded (e.g. DTS/TrueHD with no decoder), so
        // ExoPlayer would play silent video with no explanation. Say so
        // in plain words, once. With the bundled FFmpeg decoder this
        // should rarely fire.
        if (!audioNoticeShown) {
          var hasAudio = false
          var audioPlayable = false
          for (group in tracks.groups) {
            if (group.type == C.TRACK_TYPE_AUDIO) {
              hasAudio = true
              if (group.isSupported || group.isSelected) audioPlayable = true
            }
          }
          if (hasAudio && !audioPlayable) {
            audioNoticeShown = true
            Toast.makeText(
              this@PlayerActivity,
              "This video's sound format isn't supported — try another quality",
              Toast.LENGTH_LONG,
            ).show()
          }
        }
        if (releaseQualities.size <= 1) {
          val heights = linkedSetOf<Int>()
          for (group in tracks.groups) {
            if (group.type == C.TRACK_TYPE_VIDEO) {
              for (i in 0 until group.length) {
                val h = group.getTrackFormat(i).height
                if (h > 0) heights.add(h)
              }
            }
          }
          val list = heights.toList()
          if (list != detectedTrackHeights) {
            detectedTrackHeights = list
            rebuildQualityPills()
          }
        }
      }

      override fun onPlaybackStateChanged(playbackState: Int) {
        if (playbackState == Player.STATE_ENDED) {
          ended = true
          if (autoNext && nextSeason > 0 && nextEpisode > 0) {
            startNextCountdown()
          }
        } else if (playbackState == Player.STATE_BUFFERING || playbackState == Player.STATE_READY) {
          ended = false
          cancelNextCountdown()
        }
      }

      override fun onPlayerError(error: PlaybackException) {
        if (!useProxyFallback && !retriedWithProxy && proxyUrl.isNotBlank() && proxyUrl != streamUrl) {
          retriedWithProxy = true
          savedPosition = player.currentPosition.coerceAtLeast(0L)
          uiHandler.post { initializePlayer(useProxyFallback = true) }
          return
        }
        showError("Playback failed: ${error.errorCodeName}\n${error.cause?.localizedMessage ?: error.localizedMessage ?: ""}")
      }
    })

    exoPlayer = player
    playerView.player = player
    player.prepare()
    startPositionPolling()
  }

  private fun showError(msg: String) {
    errorText.text = msg.trim()
    errorBox.visibility = View.VISIBLE
  }

  private fun releasePlayer(savePosition: Boolean = true) {
    stopPositionPolling()
    cancelNextCountdown()
    exoPlayer?.let {
      if (savePosition) {
        savedPosition = it.currentPosition.coerceAtLeast(0L)
        lastPositionSeconds = savedPosition / 1000L
        if (it.duration != C.TIME_UNSET && it.duration > 0L) {
          lastDurationSeconds = it.duration / 1000L
        }
        savedPlayWhenReady = it.playWhenReady
      }
      it.release()
    }
    exoPlayer = null
    trackSelector = null
    playerView.player = null
  }

  private fun hideSystemBars() {
    val controller = WindowInsetsControllerCompat(window, window.decorView)
    controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    controller.hide(WindowInsetsCompat.Type.systemBars())
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) hideSystemBars()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    // Release the old episode's player before resetting/reading the new intent
    // so releasePlayer doesn't overwrite savedPosition with the old timestamp.
    releasePlayer(savePosition = false)
    savedPosition = 0L
    savedPlayWhenReady = true
    retriedWithProxy = false
    resetState()
    readIntent(intent)
    refreshEpisodeUi()
    applyBrightness()
    rebuildQualityPills()
    initializePlayer()
  }

  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    exoPlayer?.let {
      savedPosition = it.currentPosition.coerceAtLeast(0L)
      savedPlayWhenReady = it.playWhenReady
    }
    outState.putLong(STATE_POSITION, savedPosition)
    outState.putBoolean(STATE_PLAY_WHEN_READY, savedPlayWhenReady)
  }

  override fun onPause() {
    super.onPause()
    exoPlayer?.pause()
  }

  override fun onStop() {
    super.onStop()
    exoPlayer?.pause()
  }

  override fun onDestroy() {
    // Tell the frontend the player is gone (backed out / next / prev) so
    // it stops polling and stops any torrent stream feeding this player.
    closed = true
    autoNextPending = false
    uiHandler.removeCallbacksAndMessages(null)
    applyBrightness(overrideOff = true)
    releasePlayer()
    super.onDestroy()
  }
}
