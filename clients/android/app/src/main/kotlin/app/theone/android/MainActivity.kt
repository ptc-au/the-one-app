package app.theone.android

import android.app.Activity
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsetsController
import org.bloodlang.ui.BloodView

class MainActivity : Activity() {
    private var bloodView: BloodView? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Edge-to-edge OLED black canvas with light system bar icons.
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

        val serverUrl = intent?.getStringExtra("server")
        val person = intent?.getStringExtra("person") ?: "android-user"
        val device = intent?.getStringExtra("device") ?: "android-phone"
        val demo = intent?.getBooleanExtra("demo", false) ?: false

        OneBridge.configure(
            dataDir = filesDir.absolutePath,
            serverUrl = serverUrl,
            person = person,
            device = device,
            demo = demo,
        )

        val view = BloodView(this, BloodView.Blending.LINEAR, BloodView.SurfaceMode.OPAQUE).apply {
            id = VIEW_ID
            setDarkStatusBarIcons(false)
            setBackgroundColor(Color.BLACK)
        }
        bloodView = view
        setContentView(view)
        OneBridge.nativeStartWorker(view)
    }

    override fun onDestroy() {
        OneBridge.nativeStopWorker()
        bloodView = null
        super.onDestroy()
    }

    companion object {
        private const val VIEW_ID = 0x544F4E45
    }
}
