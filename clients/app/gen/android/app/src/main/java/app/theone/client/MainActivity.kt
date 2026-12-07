package app.theone.client

import android.Manifest
import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.webkit.MimeTypeMap
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.Keep
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import androidx.core.net.toUri
import app.theone.renderer.NativeHost
import java.io.File

/**
 * The app's Android activity: hosts the native wgpu shell (`NativeHost`) directly with no WebView or Tauri,
 * handles deep links, App Links, notification taps, system bar theme, external URLs/files, Settings, and
 * predictive back.
 */
@Keep
class MainActivity : AppCompatActivity() {
  private var gate: Gate? = null
  /** Light or dark, as Colour Mode has it on this device, or "" as the system is. */
  private var theme = ""
  private lateinit var notificationPermission: ActivityResultLauncher<String>
  private var pendingPermissionId: Long = 0

  override fun onCreate(savedInstanceState: Bundle?) {
    Crashes.install(this)
    dress()
    super.onCreate(savedInstanceState)
    current = this
    notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val id = pendingPermissionId
      pendingPermissionId = 0
      if (id != 0L) Notifications.permissionResult(id, granted)
    }
    NativeHost.attach(this) { gate?.pass() }
    exited()
    val link = intent?.dataString
    val tap = intent?.getStringExtra("app")
    start(this, dataDir.absolutePath, link, tap)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    intent.getStringExtra("app")?.takeIf { it.isNotEmpty() }?.let { tapped(it) }
    intent.dataString?.takeIf { it.isNotEmpty() }?.let { openLink(it) }
  }

  override fun onDestroy() {
    if (current === this) current = null
    if (focused === this) focused = null
    super.onDestroy()
  }

  /**
   * Tells Telemetry, once each, the exits Android says weren't the app's own, since the last it told: a crash, a native
   * crash, an ANR, the system's low memory killer, a signal, or the app held to its limits (`ApplicationExitInfo`, from
   * Android 11). A person swiping it away or Android stopping it for an update isn't one.
   */
  private fun exited() {
    Crashes.told(this)?.let { Notifications.exited("the app crashed: $it") }
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
    val kept = getSharedPreferences("exits", MODE_PRIVATE)
    val told = kept.getLong("told", 0)
    val wrong = mapOf(
      ApplicationExitInfo.REASON_CRASH to "crash",
      ApplicationExitInfo.REASON_CRASH_NATIVE to "native crash",
      ApplicationExitInfo.REASON_ANR to "not responding",
      ApplicationExitInfo.REASON_LOW_MEMORY to "low memory",
      ApplicationExitInfo.REASON_SIGNALED to "signal",
      ApplicationExitInfo.REASON_INITIALIZATION_FAILURE to "initialisation failure",
      ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE to "excessive resource use",
      ApplicationExitInfo.REASON_FREEZER to "frozen",
    )
    val exits = getSystemService(ActivityManager::class.java).getHistoricalProcessExitReasons(null, 0, 8).filter { it.timestamp > told }
    for (exit in exits.sortedBy { it.timestamp }) {
      val why = wrong[exit.reason] ?: continue
      Notifications.exited("Android ended the app: $why (${exit.description ?: "no description"}), status ${exit.status}, importance ${exit.importance}, ${exit.rss / 1024} MB")
    }
    exits.maxOfOrNull { it.timestamp }?.let { kept.edit().putLong("told", it).apply() }
  }

  override fun onStart() {
    super.onStart()
    visible(true)
  }

  override fun onStop() {
    visible(false)
    super.onStop()
    Widgets.redraw(this)
  }

  /** Whether a key pressed now comes here, as a remote's does: Computer Use presses keys here as one (`ComputerUse.kt`). */
  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) focused = this else if (focused === this) focused = null
  }

  /** Its home-screen widgets are drawn again as it opens and as it's left (`onStop`), so they show what was just seen in it. */
  override fun onResume() {
    super.onResume()
    Widgets.redraw(this)
  }

  /** The window isn't made again when the system's light or dark changes, so its bars follow it here. */
  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    dress()
    NativeHost.configurationChanged(this)
  }

  /**
   * The system's bars follow light and dark as the native shell does, Colour Mode's or the system's: what shows
   * behind them, the background (`colors.xml`), and whether their icons are dark or light.
   */
  private fun dress() {
    val night = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    val dark = if (theme.isEmpty()) night else theme == "dark"
    window.setBackgroundDrawable(ColorDrawable(getColor(if (dark) R.color.dark else R.color.light)))
    val style = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT) { dark }
    enableEdgeToEdge(style, style)
  }

  /**
   * Predictive back: intercepts back only when an app window is open over the Home Screen or the root window has
   * something open over its page (a sheet, dialog, or menu); otherwise Android handles back with predictive home.
   */
  override fun getOnBackInvokedDispatcher(): OnBackInvokedDispatcher =
    gate ?: Gate(super.getOnBackInvokedDispatcher()).also { gate = it }

  private inner class Gate(private val window: OnBackInvokedDispatcher) : OnBackInvokedDispatcher {
    private val asked = mutableMapOf<OnBackInvokedCallback, Int>()
    private var passed = false

    override fun registerOnBackInvokedCallback(priority: Int, callback: OnBackInvokedCallback) {
      asked[callback] = priority
      if (passed) window.registerOnBackInvokedCallback(priority, callback)
    }

    override fun unregisterOnBackInvokedCallback(callback: OnBackInvokedCallback) {
      if (asked.remove(callback) != null && passed) window.unregisterOnBackInvokedCallback(callback)
    }

    fun pass() {
      val wanted = NativeHost.isOpen() || NativeHost.isRootCovered()
      if (passed == wanted) return
      passed = wanted
      for ((callback, priority) in asked) {
        if (passed) window.registerOnBackInvokedCallback(priority, callback) else window.unregisterOnBackInvokedCallback(callback)
      }
    }
  }

  companion object {
    init {
      System.loadLibrary("app")
    }

    /** The live activity, while created. */
    @Volatile var current: MainActivity? = null
      private set

    /** The app's window while keys come to it. */
    @Volatile var focused: MainActivity? = null
      private set

    @JvmStatic external fun start(context: Context, home: String, link: String?, tap: String?)
    @JvmStatic external fun openLink(url: String)
    @JvmStatic external fun tapped(app: String)
    @JvmStatic external fun visible(onScreen: Boolean)

    @JvmStatic
    fun setTheme(next: String?) {
      val activity = current ?: return
      activity.runOnUiThread {
        activity.theme = next ?: ""
        activity.dress()
      }
    }

    @JvmStatic
    fun openUrl(url: String) {
      val activity = current ?: return
      activity.runOnUiThread {
        val intent = Intent(Intent.ACTION_VIEW, url.toUri())
        if (url.startsWith("https://") || url.startsWith("http://")) {
          browser(activity)?.let { intent.setPackage(it) }
        }
        activity.startActivity(intent)
      }
    }

    @JvmStatic
    fun openFile(path: String) {
      val activity = current ?: return
      activity.runOnUiThread {
        val src = File(path)
        val cached = if (src.canonicalPath.startsWith(activity.cacheDir.canonicalPath)) {
          src
        } else {
          File(activity.cacheDir, src.name).also { dst -> src.copyTo(dst, overwrite = true) }
        }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", cached)
        val ext = cached.extension.lowercase()
        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
        val intent = Intent(Intent.ACTION_VIEW)
          .setDataAndType(uri, mime)
          .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.startActivity(Intent.createChooser(intent, null))
      }
    }

    @JvmStatic
    fun openSettings(which: String) {
      val activity = current ?: return
      activity.runOnUiThread {
        val intent = when (which) {
          "accessibility" -> Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
          "app" -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.packageName, null))
          else -> return@runOnUiThread
        }
        activity.startActivity(intent)
      }
    }

    @JvmStatic
    fun requestNotificationPermission(id: Long) {
      val activity = current
      if (activity == null) {
        Notifications.permissionResult(id, false)
        return
      }
      activity.runOnUiThread {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
          Notifications.permissionResult(id, NotificationManagerCompat.from(activity).areNotificationsEnabled())
        } else {
          Notifications.markAsked(activity)
          activity.pendingPermissionId = id
          activity.notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
      }
    }

    /** The package of the person's browser, so external web links (including sign-in) don't loop back into Links. */
    private fun browser(context: Context): String? {
      val dummy = Intent(Intent.ACTION_VIEW, "https://".toUri()).addCategory(Intent.CATEGORY_BROWSABLE)
      val chosen = context.packageManager.resolveActivity(dummy, PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName
      return if (chosen == "android") {
        context.packageManager.queryIntentActivities(dummy, PackageManager.MATCH_ALL).firstOrNull()?.activityInfo?.packageName
      } else {
        chosen
      }
    }
  }
}
