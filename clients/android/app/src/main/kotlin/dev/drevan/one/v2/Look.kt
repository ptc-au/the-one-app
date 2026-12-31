package dev.drevan.one.v2

import android.app.UiModeManager
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.os.Build
import android.view.accessibility.AccessibilityManager

/** What `look.blood` says about the look of these screens, for the few parts that Android draws. `T1`, `T2`, `RIM`, `SHEET` and `LINE` there are the greys 0xed, 0xa0, 0x29, 0x16 and 0x1c. */
internal fun grey(level: Int) = Color.rgb(level, level, level)

internal fun Context.dp(points: Float) = points * resources.displayMetrics.density
internal fun Context.dp(points: Int) = Math.round(dp(points.toFloat()))

/** How much larger than usual the phone's owner wants text. `ZOOM_MOST` there is the largest these screens have room for. */
internal val Context.textScale get() = resources.configuration.fontScale.coerceIn(0.85f, 2f)
internal val Context.wantsBold get() = Build.VERSION.SDK_INT >= 31 && resources.configuration.fontWeightAdjustment in 100..1000
internal val Context.wantsContrast
    get() = Build.VERSION.SDK_INT >= 34 && getSystemService(UiModeManager::class.java).contrast >= 0.5f ||
        Build.VERSION.SDK_INT >= 36 && getSystemService(AccessibilityManager::class.java).isHighContrastTextEnabled

/** How much the bar at the top of a page grows with the text, and how high it is; see `bar_h` there. */
internal val Context.barScale get() = minOf(textScale, 1.3f)
internal val Context.barHeight get() = dp(52 * maxOf(barScale, 1f))

/** The fonts that Blood draws with. */
internal object Fonts {
    private val open = HashMap<String, Typeface>()
    fun named(context: Context, name: String) = open.getOrPut(name) { Typeface.createFromAsset(context.applicationContext.assets, "fonts/$name.ttf") }
    fun regular(context: Context) = named(context, if (context.wantsBold) "AlloUI-Medium" else "AlloUI-Regular")
    fun strong(context: Context) = named(context, "AlloUI-SemiBold")
    fun icons(context: Context) = named(context, "Framework7Icons-Regular")
}
