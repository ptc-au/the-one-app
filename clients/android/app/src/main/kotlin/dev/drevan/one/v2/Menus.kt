package dev.drevan.one.v2

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.content.res.ColorStateList
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ScrollView
import android.widget.TextView
import com.google.android.material.bottomsheet.BottomSheetDialog
import org.json.JSONObject
import kotlin.math.abs

private const val RED = 0xffff6961.toInt()

/** Text that looks like what Blood draws. */
internal fun words(activity: Activity, text: String, size: Float, ink: Int, strong: Boolean = false) = TextView(activity).apply {
    this.text = text
    typeface = if (strong) Fonts.strong(activity) else Fonts.regular(activity)
    setTextColor(ink)
    setTextSize(TypedValue.COMPLEX_UNIT_PX, activity.dp(size * activity.textScale))
    includeFontPadding = false
}
internal fun pressable(fill: Int, radius: Float = 0f) = RippleDrawable(ColorStateList.valueOf(0x22ffffff), GradientDrawable().apply { setColor(fill); cornerRadius = radius }, GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = radius })

/** The questions and menus that go over the page. */
internal class Menus(private val activity: Activity, private val stage: Stage, private val session: () -> Session) {
    private var open: Any? = null

    fun close() { when (val now = open) { is AlertDialog -> now.dismiss(); is PopupWindow -> now.dismiss(); is BottomSheetDialog -> now.dismiss() }; open = null }

    /** Asks before something that is hard to undo. Only a yes goes back. */
    fun confirm(asked: JSONObject) {
        val n = asked.opt("n") ?: return
        ask(textIn(asked, "title") ?: "", textIn(asked, "message") ?: "", textIn(asked, "button") ?: "OK", asked.optBoolean("danger")) { session().news("confirmed" to n) }
    }
    fun ask(title: String, message: String, button: String, danger: Boolean, yes: () -> Unit) {
        if (open != null) return
        val box = AlertDialog.Builder(activity).setTitle(title).setMessage(message.ifEmpty { null }).setNegativeButton("Cancel", null).setPositiveButton(button) { _, _ -> if (danger) stage.buzz(); yes() }.create()
        open = box
        box.setOnDismissListener { if (open === box) open = null }
        box.show()
        if (danger) box.getButton(AlertDialog.BUTTON_POSITIVE).setTextColor(RED)
    }

    /** A few ways to go on, from the bottom of the screen. */
    fun ways(all: List<Pair<String, () -> Unit>>) {
        if (open != null) return
        val sheet = BottomSheetDialog(activity, R.style.Sheet)
        val list = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL; setPadding(0, activity.dp(12), 0, activity.dp(12)) }
        for ((name, go) in all) list.addView(words(activity, name, 17f, grey(0xed)).apply {
            gravity = Gravity.CENTER_VERTICAL
            minHeight = activity.dp(56)
            setPadding(activity.dp(24), 0, activity.dp(24), 0)
            background = pressable(Color.TRANSPARENT)
            accessibilityDelegate = asButton
            setOnClickListener { sheet.dismiss(); go() }
        }, MATCH_PARENT, WRAP_CONTENT)
        show(sheet, list)
    }
    fun show(sheet: BottomSheetDialog, content: View) {
        if (open != null) return
        open = sheet
        sheet.setContentView(content)
        sheet.setOnDismissListener { if (open === sheet) open = null }
        sheet.show()
    }
    private val asButton = object : View.AccessibilityDelegate() {
        override fun onInitializeAccessibilityNodeInfo(host: View, info: android.view.accessibility.AccessibilityNodeInfo) { super.onInitializeAccessibilityNodeInfo(host, info); info.className = "android.widget.Button" }
    }

    /** A menu next to what the finger stayed on, which it must not cover, at the setting it is for, or right under the button at the end of the bar, where the page's name stays in sight. */
    fun choose(menu: JSONObject) {
        val n = menu.opt("n") ?: return
        if (open != null) return
        val list = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL; setPadding(0, activity.dp(6), 0, activity.dp(6)) }
        val popup = PopupWindow(ScrollView(activity).apply { addView(list); isVerticalScrollBarEnabled = false }, activity.dp(264), WRAP_CONTENT, true)
        val title = textIn(menu, "title") ?: ""
        if (title.isNotEmpty()) list.addView(words(activity, title, 13f, grey(0xa0)).apply { setPadding(activity.dp(18), activity.dp(10), activity.dp(18), activity.dp(8)) }, MATCH_PARENT, WRAP_CONTENT)
        val all = rowsIn(menu, "choices")
        val hasOn = all.any { it.optBoolean("on") }
        // What stands apart from the rest is under a line of its own.
        val (apart, near) = all.withIndex().partition { it.value.optBoolean("apart") }
        for ((i, choice) in near) list.addView(row(choice, hasOn) { popup.dismiss(); session().news("chosen" to n, "choice" to i) }, MATCH_PARENT, WRAP_CONTENT)
        if (apart.isNotEmpty() && near.isNotEmpty()) list.addView(View(activity).apply { setBackgroundColor(0x1affffff) }, LinearLayout.LayoutParams(MATCH_PARENT, activity.dp(1)).apply { topMargin = activity.dp(6); bottomMargin = topMargin })
        for ((i, choice) in apart) list.addView(row(choice, hasOn) { popup.dismiss(); session().news("chosen" to n, "choice" to i) }, MATCH_PARENT, WRAP_CONTENT)

        popup.setBackgroundDrawable(GradientDrawable().apply { setColor(grey(0x26)); cornerRadius = activity.dp(16f); setStroke(activity.dp(1), grey(0x33)) })
        popup.contentView.clipToOutline = true
        popup.elevation = activity.dp(16f)
        popup.inputMethodMode = PopupWindow.INPUT_METHOD_NOT_NEEDED
        popup.isClippingEnabled = true
        popup.animationStyle = R.style.Menu
        popup.setOnDismissListener { if (open === popup) open = null; stage.dropLifted() }
        open = popup

        val held = menu.optJSONObject("lift")
        val from = menu.optJSONObject("from") ?: held
        val at = if (from != null) stage.placePx(from) else if (menu.has("x")) stage.placePx(json("x" to menu.opt("x"), "y" to menu.opt("y"), "w" to 1, "h" to 1))
            else stage.pagePx.apply { right -= activity.dp(4); left = right - activity.dp(44); top += activity.barHeight.toInt(); bottom = top }
        val room = stage.pagePx
        at.intersect(room)
        // The page moves when the keyboard comes or goes, and a picture over it would stay behind as a second bubble.
        if (held != null && stage.isSettled) stage.lift(held)
        val gap = activity.dp(8)
        popup.contentView.measure(View.MeasureSpec.makeMeasureSpec(popup.width, View.MeasureSpec.EXACTLY), View.MeasureSpec.UNSPECIFIED)
        val high = popup.contentView.measuredHeight
        val (under, over) = room.bottom - at.bottom - 2 * gap to at.top - room.top - 2 * gap
        val below = high <= under || under >= over
        popup.height = minOf(high, maxOf(under, over))
        // The button in the middle of the bar has its menu in the middle too.
        val x = (if (abs(at.centerX() - room.centerX()) < activity.dp(24)) at.centerX() - popup.width / 2 else if (at.centerX() > room.centerX()) at.right - popup.width else at.left).coerceIn(room.left + gap, maxOf(room.left + gap, room.right - popup.width - gap))
        popup.showAtLocation(stage, Gravity.NO_GRAVITY, x, if (below) at.bottom + gap else at.top - gap - popup.height)
    }

    private fun row(choice: JSONObject, hasOn: Boolean, go: () -> Unit) = LinearLayout(activity).apply {
        val ink = if (choice.optBoolean("danger")) RED else grey(0xed)
        gravity = Gravity.CENTER_VERTICAL
        minimumHeight = activity.dp(46)
        setPadding(activity.dp(18), activity.dp(8), activity.dp(16), activity.dp(8))
        background = pressable(Color.TRANSPARENT)
        if (hasOn) addView(if (choice.optBoolean("on")) sign("checkmark", ink) else View(activity), LinearLayout.LayoutParams(activity.dp(28), WRAP_CONTENT))
        val lines = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        lines.addView(words(activity, textIn(choice, "label") ?: "", 16f, ink))
        textIn(choice, "note")?.takeIf { it.isNotEmpty() }?.let { note -> lines.addView(words(activity, note, 13f, grey(0xa0)).apply { setPadding(0, activity.dp(3), 0, 0) }) }
        addView(lines, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        textIn(choice, "symbol")?.takeIf { it.isNotEmpty() }?.let { addView(sign(it, ink), LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { leftMargin = activity.dp(12) }) }
        accessibilityDelegate = asButton
        isSelected = choice.optBoolean("on")
        setOnClickListener { go() }
    }

    /** An image of the app itself, or a sign from the icon font for one of the iPhone's. */
    private fun sign(symbol: String, ink: Int): View {
        if ("$symbol.png" in marks) return ImageView(activity).apply {
            setImageBitmap(activity.assets.open("marks/$symbol.png").use { BitmapFactory.decodeStream(it) })
            if (symbol.startsWith("ph-")) setColorFilter(ink)
            adjustViewBounds = true
            maxWidth = activity.dp(20); maxHeight = maxWidth
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        return icon(activity, symbol, 20f, ink)
    }
    private val marks by lazy { activity.assets.list("marks")!!.toSet() }

    /** Hands text to another app. */
    fun share(text: String) = activity.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), null))
}

internal fun icon(activity: Activity, symbol: String, size: Float, ink: Int) = TextView(activity).apply {
    text = Native.icon(symbol.toByteArray())?.decodeToString() ?: ""
    typeface = Fonts.icons(activity)
    fontFeatureSettings = "liga"
    includeFontPadding = false
    gravity = Gravity.CENTER
    setTextColor(ink)
    setTextSize(TypedValue.COMPLEX_UNIT_PX, activity.dp(size))
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
}
