package app.theone.android

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.WindowInsetsController
import org.bloodlang.ui.BloodView
import java.io.File
import java.security.SecureRandom

class MainActivity : Activity() {
    private var bloodView: BloodView? = null
    private var ownerId: Long = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        configureSystemBars()
        mountIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (BuildConfig.DEBUG && hasDebugLaunchExtras(intent)) {
            teardown()
            mountIntent(intent)
        }
    }

    override fun onDestroy() {
        teardown()
        super.onDestroy()
    }

    private fun configureSystemBars() {
        window.decorView.setBackgroundColor(Color.BLACK)
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            window.insetsController?.setSystemBarsAppearance(
                0,
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                    WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,
            )
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                    View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                    View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                )
        }
    }

    private fun hasDebugLaunchExtras(intent: Intent?): Boolean {
        if (intent == null) return false
        return intent.hasExtra("server") || intent.hasExtra("demo") ||
            intent.hasExtra("person") || intent.hasExtra("device")
    }

    private fun getOrCreateId(key: String, prefix: String): String {
        val prefs = getSharedPreferences(IDENTITY_PREFS, MODE_PRIVATE)
        val existing = prefs.getString(key, null)
        if (!existing.isNullOrBlank()) return existing
        val bytes = ByteArray(8)
        SecureRandom().nextBytes(bytes)
        val hex = bytes.joinToString("") { "%02x".format(it) }
        val generated = "$prefix-$hex"
        prefs.edit().putString(key, generated).apply()
        return generated
    }

    private fun ensureCaCerts() {
        val target = File(filesDir, "cacert.pem")
        val tmp = File(filesDir, "cacert.pem.tmp")
        try {
            assets.open("certs/cacert.pem").use { input ->
                tmp.outputStream().use { output -> input.copyTo(output) }
            }
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
        } catch (e: Exception) {
            Log.w(LOG_TAG, "failed to copy bundled cacert.pem", e)
            tmp.delete()
        }
    }

    private fun mountIntent(launchIntent: Intent?) {
        ensureCaCerts()
        val persistedDevice = getOrCreateId(KEY_DEVICE_ID, "android")
        val persistedPerson = getOrCreateId(KEY_PERSON_ID, "person")

        val serverUrl = if (BuildConfig.DEBUG) launchIntent?.getStringExtra("server") else null
        val explicitPerson = if (BuildConfig.DEBUG) {
            launchIntent?.getStringExtra("person")?.takeIf { it.isNotBlank() }
        } else {
            null
        }
        val person = explicitPerson ?: persistedPerson
        val personExplicit = explicitPerson != null
        val device = if (BuildConfig.DEBUG) {
            launchIntent?.getStringExtra("device")?.takeIf { it.isNotBlank() } ?: persistedDevice
        } else {
            persistedDevice
        }
        val demo = if (BuildConfig.DEBUG) launchIntent?.getBooleanExtra("demo", false) ?: false else false
        val isPhone = resources.configuration.smallestScreenWidthDp < 600

        val nextOwner = OneBridge.configure(
            dataDir = filesDir.absolutePath,
            serverUrl = serverUrl,
            person = person,
            personExplicit = personExplicit,
            device = device,
            demo = demo,
            isPhone = isPhone,
        )
        ownerId = nextOwner

        val view = BloodView(this, BloodView.Blending.LINEAR, BloodView.SurfaceMode.OPAQUE).apply {
            id = VIEW_ID
            setDarkStatusBarIcons(false)
            setBackgroundColor(Color.BLACK)
        }
        bloodView = view
        setContentView(view)
        OneBridge.nativeStartWorker(nextOwner, view)
    }

    private fun teardown() {
        val current = ownerId
        ownerId = 0L
        if (current != 0L) {
            OneBridge.nativeStopWorker(current)
        }
        bloodView = null
    }

    companion object {
        private const val LOG_TAG = "the-one-app"
        private const val VIEW_ID = 0x544F4E45
        private const val IDENTITY_PREFS = "one_app_identity"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_PERSON_ID = "person_id"
    }
}
