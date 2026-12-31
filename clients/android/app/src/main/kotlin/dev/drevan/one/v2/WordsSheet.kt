package dev.drevan.one.v2

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.graphics.Paint
import android.graphics.Typeface
import android.text.Layout
import android.text.SpannableStringBuilder
import android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
import android.text.SpannedString
import android.text.TextPaint
import android.text.method.LinkMovementMethod
import android.text.style.AbsoluteSizeSpan
import android.text.style.BackgroundColorSpan
import android.text.style.ForegroundColorSpan
import android.text.style.LeadingMarginSpan
import android.text.style.LineHeightSpan
import android.text.style.StrikethroughSpan
import android.text.style.TabStopSpan
import android.text.style.TypefaceSpan
import android.text.style.URLSpan
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.widget.NestedScrollView
import com.google.android.material.bottomsheet.BottomSheetDialog
import org.json.JSONObject

/** What is copied is the text alone. With its looks it would be light grey on someone's white page. */
internal fun copy(activity: Activity, text: String) = activity.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Text", text))

/** Shows the text of a message where some of its words can be picked. */
internal class WordsSheet(private val activity: Activity, picked: JSONObject) {
    private val body = object : TextView(activity) {
        override fun onTextContextMenuItem(id: Int): Boolean {
            if (id != android.R.id.copy) return super.onTextContextMenuItem(id)
            copy(activity, text.substring(minOf(selectionStart, selectionEnd), maxOf(selectionStart, selectionEnd)))
            clearFocus()
            return true
        }
    }
    val sheet = BottomSheetDialog(activity, R.style.Sheet)
    val content: View

    init {
        val head = LinearLayout(activity).apply { gravity = Gravity.CENTER_VERTICAL; setPadding(activity.dp(20), 0, activity.dp(8), 0) }
        head.addView(words(activity, "Select text", 16f, grey(0xed), true).apply { isAccessibilityHeading = true }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        head.addView(words(activity, "Done", 16f, grey(0xed), true).apply {
            gravity = Gravity.CENTER
            background = pressable(0, activity.dp(22f))
            setPadding(activity.dp(14), 0, activity.dp(14), 0)
            setOnClickListener { sheet.dismiss() }
        }, LinearLayout.LayoutParams(WRAP_CONTENT, activity.dp(44)))
        body.apply {
            typeface = Fonts.regular(activity)
            setLineSpacing(activity.dp(3f), 1f)
            setPadding(activity.dp(20), activity.dp(8), activity.dp(20), activity.dp(32))
            setTextColor(grey(0xed))
            setLinkTextColor(0xff82b4e6.toInt())
            highlightColor = 0x5582b4e6
            text = textOf(picked)
            setTextIsSelectable(true)
            movementMethod = LinkMovementMethod.getInstance()
        }
        content = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            addView(head, MATCH_PARENT, activity.dp(56))
            addView(NestedScrollView(activity).apply { addView(body, MATCH_PARENT, WRAP_CONTENT) }, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        }
        sheet.behavior.peekHeight = activity.resources.displayMetrics.heightPixels / 2
    }

    private fun faceOf(run: JSONObject, heavy: Boolean): Typeface = when {
        run.optInt("c") != 0 -> Fonts.named(activity, "GeistMono-Regular")
        run.optInt("i") != 0 -> Fonts.named(activity, "AlloUI-Italic")
        heavy || run.optInt("b") != 0 -> Fonts.strong(activity)
        else -> Fonts.regular(activity)
    }

    /** The words of one line, without what puts it in its place. */
    private fun wordsOf(line: JSONObject, heavy: Boolean): SpannableStringBuilder {
        val level = line.optInt("level").coerceIn(0, 6)
        val quiet = line.real("quiet") != 0f || line.optInt("quotes") != 0
        val out = SpannableStringBuilder()
        for (run in rowsIn(line, "runs")) {
            val text = textIn(run, "t")?.ifEmpty { null } ?: continue
            val code = run.optInt("c") != 0
            val looks = arrayListOf(TypefaceSpan(faceOf(run, heavy || level > 0)), AbsoluteSizeSpan(activity.dp(SIZES[level] * activity.textScale * if (code) 0.88f else 1f).toInt()), ForegroundColorSpan(grey(if (quiet) 0xa0 else 0xed)))
            if (code && line.optInt("block") == 0) looks += BackgroundColorSpan(grey(0x29))
            if (run.optInt("s") != 0) looks += StrikethroughSpan()
            val link = textIn(run, "u")
            if (link != null && Regex("https?://.*", RegexOption.IGNORE_CASE).matches(link)) { looks.removeAt(2); looks += object : URLSpan(link) { override fun updateDrawState(paint: TextPaint) { super.updateDrawState(paint); paint.isUnderlineText = false } } }
            val from = out.length
            out.append(text)
            for (each in looks) out.setSpan(each, from, out.length, SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        return out
    }

    private fun wide(text: CharSequence) = Layout.getDesiredWidth(text, body.paint)

    /** Where the columns of a table start, after its first. */
    private fun stopsOf(rows: List<CharSequence>): List<TabStopSpan> {
        val most = ArrayList<Float>()
        for (row in rows) {
            var from = 0
            row.split("\t").forEachIndexed { i, cell ->
                val w = wide(row.subSequence(from, from + cell.length))
                from += cell.length + 1
                if (i < most.size) most[i] = maxOf(most[i], w) else most += w
            }
        }
        var at = 0f
        return most.dropLast(1).map { at += it + activity.dp(20f); TabStopSpan.Standard(at.toInt()) }
    }

    /** Room over the first line of a paragraph. */
    private class Gap(private val px: Int) : LineHeightSpan {
        override fun chooseHeight(text: CharSequence, start: Int, end: Int, spanStart: Int, line: Int, m: Paint.FontMetricsInt) {
            // The same numbers come back for each line, so what the first one added goes off again.
            if (start == (text as android.text.Spanned).getSpanStart(this)) { m.ascent -= px; m.top -= px; added = true } else if (added) { m.ascent += px; m.top += px; added = false }
        }
        private var added = false
    }

    private fun textOf(picked: JSONObject): CharSequence {
        val all = SpannableStringBuilder()
        val lines = rowsIn(picked, "lines")
        val indent = activity.dp(18)
        var stops = emptyList<TabStopSpan>()
        lines.forEachIndexed { i, line ->
            val before = lines.getOrNull(i - 1)
            fun has(json: JSONObject?, key: String) = json != null && (json.optInt(key) != 0 || json.optBoolean(key))
            val row = has(line, "row")
            val first = row && !has(before, "row")
            val words = wordsOf(line, first)
            if (first) stops = stopsOf(listOf(words) + lines.drop(i + 1).takeWhile { has(it, "row") }.map { wordsOf(it, false) })
            val depth = line.optInt("depth")
            val inPx = indent * line.optInt("quotes")
            var (start, rest) = inPx + indent * depth to inPx + indent * depth
            textIn(line, "mark")?.takeIf { it.isNotEmpty() }?.let { mark ->
                val sign = SpannableStringBuilder("$mark ")
                for (look in listOf(TypefaceSpan(Fonts.regular(activity)), AbsoluteSizeSpan(activity.dp(16 * activity.textScale).toInt()), ForegroundColorSpan(grey(0xa0)))) sign.setSpan(look, 0, sign.length, SPAN_EXCLUSIVE_EXCLUSIVE)
                words.insert(0, sign)
                start = inPx + indent * maxOf(depth - 1, 0)
                rest = start + wide(SpannedString(sign)).toInt()
            }
            // What doesn't fit of a row goes on under it, in from where rows start.
            if (row) rest = inPx + indent * 2
            val near = has(line, "tight") && has(before, "tight")
            val gap = if (i == 0) 0 else if (line.optInt("level") > 0) 20 else if (near && !first) (if (row) 8 else 5) else 12
            if (i > 0) all.append("\n")
            val from = all.length
            all.append(words)
            if (all.length == from) return@forEachIndexed
            if (start > 0 || rest > 0) all.setSpan(LeadingMarginSpan.Standard(start, rest), from, all.length, SPAN_EXCLUSIVE_EXCLUSIVE)
            if (row) for (stop in stops) all.setSpan(TabStopSpan.Standard(stop.tabStop), from, all.length, SPAN_EXCLUSIVE_EXCLUSIVE)
            if (gap > 0) all.setSpan(Gap(activity.dp(gap)), from, all.length, SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        return all
    }

    private companion object { val SIZES = floatArrayOf(16f, 22f, 19f, 17f, 16f, 16f, 16f) }
}
