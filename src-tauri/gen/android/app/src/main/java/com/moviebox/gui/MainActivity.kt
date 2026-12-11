package com.moviebox.gui

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  // Smooth scrolling (Track 2): the OS / Chromium reset the window's
  // frame-rate preference when the window loses focus, so re-apply the
  // user's saved refresh-rate mode every time we come back. "auto"
  // (the default) clears the preference and lets the system decide.
  override fun onResume() {
    super.onResume()
    PlayerPlugin.applySavedRefreshRate(this)
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) PlayerPlugin.applySavedRefreshRate(this)
  }
}
