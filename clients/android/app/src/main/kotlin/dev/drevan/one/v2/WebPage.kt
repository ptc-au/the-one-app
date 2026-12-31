package dev.drevan.one.v2

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Message
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

internal fun isWeb(url: Uri) = url.scheme?.lowercase() in listOf("http", "https") && !url.host.isNullOrEmpty()
/** Opens an address in another app. False when there is none for it. */
internal fun leaveFor(context: Context, url: Uri) = try { context.startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE)); true } catch (_: ActivityNotFoundException) { false }

/** The website of an app, under the same bar as Blood draws. Each Group has cookies and sign-ins of its own. */
class WebPage : ComponentActivity() {
    private lateinit var url: Uri
    private lateinit var all: LinearLayout
    private lateinit var head: LinearLayout
    private lateinit var title: TextView
    private lateinit var bar: View
    private lateinit var failed: LinearLayout
    private lateinit var why: TextView
    private var web: WebView? = null
    /** What Retry gets again. */
    private var wanted: String? = null
    private var picks: ValueCallback<Array<Uri>>? = null
    private val picker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { picks?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(it.resultCode, it.data)); picks = null }
    private val back = object : OnBackPressedCallback(false) { override fun handleOnBackPressed() { web?.goBack() } }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        url = intent.data ?: return finish()
        val name = intent.getStringExtra(NAME) ?: ""
        setTitle(name)

        head = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        head.addView(icon(this, "chevron.left", 20f, grey(0xed)).apply {
            background = pressable(Color.TRANSPARENT, dp(22f))
            contentDescription = "Back"
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
            setOnClickListener { finish() }
        }, LinearLayout.LayoutParams(dp(44), dp(44)).apply { leftMargin = dp(5) })
        title = words(this, name, 16f, grey(0xed), true).apply { gravity = Gravity.CENTER; isSingleLine = true; ellipsize = TextUtils.TruncateAt.END; isAccessibilityHeading = true }
        // As much room as Back takes, so the name is in the middle.
        head.addView(title, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { rightMargin = dp(49) })

        why = words(this, "", 16f, grey(0xa0)).apply { gravity = Gravity.CENTER }
        val again = words(this, "Retry", 16f, Color.BLACK, true).apply { background = pressable(grey(0xed), dp(12f)); setPadding(dp(24), dp(14), dp(24), dp(14)); setOnClickListener { load(wanted ?: url.toString()) } }
        failed = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.BLACK)
            setPadding(dp(32), 0, dp(32), 0)
            isClickable = true
            visibility = View.GONE
            addView(why, WRAP_CONTENT, WRAP_CONTENT)
            addView(again, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = dp(20) })
        }
        bar = View(this).apply { setBackgroundColor(grey(0xed)); alpha = 0f; pivotX = 0f }
        val place = FrameLayout(this)
        // Without this the pages of all Groups would share what they keep.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) web = WebView(this).also { view ->
            val group = intent.getStringExtra(GROUP) ?: ""
            ProfileStore.getInstance().getOrCreateProfile(group)
            WebViewCompat.setProfile(view, group)
            view.settings.javaScriptEnabled = true
            view.settings.domStorageEnabled = true
            view.settings.setSupportMultipleWindows(true)
            // Black until a page is there, so a dark one never flashes white.
            view.setBackgroundColor(Color.BLACK)
            view.webViewClient = Pages()
            view.webChromeClient = Asks()
            place.addView(view, MATCH_PARENT, MATCH_PARENT)
        }
        place.addView(failed, MATCH_PARENT, MATCH_PARENT)
        place.addView(bar, MATCH_PARENT, dp(2))
        all = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.BLACK)
            addView(head, MATCH_PARENT, barHeight.toInt())
            addView(View(this@WebPage).apply { setBackgroundColor(grey(0x1c)) }, MATCH_PARENT, dp(1))
            addView(place, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        }
        ViewCompat.setOnApplyWindowInsetsListener(all) { view, insets ->
            val sides = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(sides.left, sides.top, sides.right, sides.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(all)
        onBackPressedDispatcher.addCallback(this, back)
        load(url.toString())
    }

    override fun onConfigurationChanged(now: Configuration) {
        super.onConfigurationChanged(now)
        head.layoutParams = head.layoutParams.apply { height = barHeight.toInt() }
        title.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, dp(16 * barScale))
    }

    override fun onDestroy() { web?.destroy(); super.onDestroy() }

    private fun load(address: String) { val view = web; if (view == null) failedAt(address, "This page needs a newer Android System WebView. You can update it in the Play Store.") else view.loadUrl(address) }
    private fun failedAt(address: String, because: String) { wanted = address; why.text = because; failed.visibility = View.VISIBLE; why.announceForAccessibility(because) }

    private fun sameOrigin(to: Uri): Boolean {
        fun origin(of: Uri) = Triple(of.scheme?.lowercase(), of.host?.lowercase(), if (of.port > 0) of.port else if (of.scheme?.lowercase() == "https") 443 else 80)
        return isWeb(to) && origin(to) == origin(url)
    }

    private inner class Pages : WebViewClient() {
        /** Whether the page that loads now went wrong. */
        private var broke = false
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val to = request.url
            if (!request.isForMainFrame || sameOrigin(to) || to.scheme in listOf("about", "blob", "data")) return false
            // Mail, phone and other apps' links open there, but only when tapped.
            if (isWeb(to) || request.hasGesture()) leaveFor(this@WebPage, to)
            // The app's first page led away, so there is nothing here to stay on.
            if (isWeb(to) && view.copyBackForwardList().size == 0) failedAt(url.toString(), "This page opened in the browser")
            return true
        }
        override fun onPageStarted(view: WebView, address: String, icon: Bitmap?) { broke = false }
        override fun onPageCommitVisible(view: WebView, address: String) {
            if (broke) return
            wanted = null
            failed.visibility = View.GONE
            // A page that paints no background counts on the white that a browser has behind it.
            view.setBackgroundColor(Color.WHITE)
        }
        override fun doUpdateVisitedHistory(view: WebView, address: String, again: Boolean) { back.isEnabled = view.canGoBack() }
        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) { if (request.isForMainFrame) { broke = true; failedAt(request.url.toString(), error.description.toString()) } }
        /** Android ends a page that takes too much memory. Its view is of no use after that. */
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean { finish(); return true }
    }

    private inner class Asks : WebChromeClient() {
        override fun onProgressChanged(view: WebView, part: Int) {
            bar.animate().cancel()
            bar.scaleX = part / 100f
            bar.animate().alpha(if (part < 100) 1f else 0f).setDuration(200)
        }
        /** A link for a new window opens in the browser. What it is for only shows in a view of its own. */
        override fun onCreateWindow(view: WebView, dialog: Boolean, gesture: Boolean, result: Message): Boolean {
            val other = WebView(this@WebPage)
            other.webViewClient = object : WebViewClient() { override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean { if (isWeb(request.url)) leaveFor(this@WebPage, request.url); view.post { view.destroy() }; return true } }
            (result.obj as WebView.WebViewTransport).webView = other
            result.sendToTarget()
            return true
        }
        override fun onShowFileChooser(view: WebView, then: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            picks?.onReceiveValue(null)
            picks = then
            return try { picker.launch(params.createIntent()); true } catch (_: ActivityNotFoundException) { picks = null; false }
        }
        private fun box(from: String, message: String) = AlertDialog.Builder(this@WebPage).setTitle(Uri.parse(from).host ?: title.text).setMessage(message)
        override fun onJsAlert(view: WebView, from: String, message: String, done: JsResult): Boolean { box(from, message).setPositiveButton("OK", null).setOnDismissListener { done.confirm() }.show(); return true }
        override fun onJsConfirm(view: WebView, from: String, message: String, done: JsResult): Boolean {
            box(from, message).setNegativeButton("Cancel") { _, _ -> done.cancel() }.setPositiveButton("OK") { _, _ -> done.confirm() }.setOnCancelListener { done.cancel() }.show()
            return true
        }
        override fun onJsPrompt(view: WebView, from: String, message: String, text: String?, done: JsPromptResult): Boolean {
            val field = EditText(this@WebPage).apply { setText(text) }
            box(from, message).setView(field).setNegativeButton("Cancel") { _, _ -> done.cancel() }.setPositiveButton("OK") { _, _ -> done.confirm(field.text.toString()) }.setOnCancelListener { done.cancel() }.show()
            return true
        }
    }

    companion object {
        private const val NAME = "name"
        private const val GROUP = "group"
        fun opening(context: Context, url: Uri, name: String, group: String): Intent = Intent(context, WebPage::class.java).setData(url).putExtra(NAME, name).putExtra(GROUP, group)
    }
}
