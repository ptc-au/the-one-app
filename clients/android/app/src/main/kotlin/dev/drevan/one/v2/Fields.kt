package dev.drevan.one.v2

import android.annotation.SuppressLint
import android.app.DatePickerDialog
import android.content.Context
import android.graphics.Color
import android.graphics.Rect
import android.icu.text.DecimalFormatSymbols
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import java.time.LocalDate
import java.time.format.DateTimeParseException

/** Holds the field that Android draws and cuts it off at its edges, so that one in an app's screen scrolls under the bar at the top like the rest of the page. Blood draws the box around it. */
internal class Fields(context: Context, private val does: Does) : ViewGroup(context) {
    interface Does {
        fun typed(text: String, height: Float)
        /** [Ev.ENTER] or [Ev.ESCAPE]. */
        fun key(key: Int)
    }

    private val draft = Field(context, true)
    private val line = Field(context, false)
    /** The one that is typed in. */
    private var typing: Field? = null
    private var kind = ""
    /** Where that one is, and the look of its lines. */
    private val place = Rect()
    private var inPage = false
    private var picker: DatePickerDialog? = null
    val isOpen get() = typing != null

    init { for (each in listOf(draft, line)) { each.visibility = GONE; addView(each) } }

    /** Puts the field for [kind] at [at] in here. */
    fun move(at: Rect) {
        if (at == place) return
        place.set(at)
        requestLayout()
    }

    fun open(newKind: String, label: String, said: String, page: Boolean) {
        val opening = typing == null
        val next = if (newKind == "text") draft else line
        val old = typing.takeIf { it !== next }
        typing = null
        picker?.dismiss()
        kind = newKind
        inPage = page
        next.take(newKind)
        next.contentDescription = label
        next.look()
        next.setText(said)
        next.setSelection(next.length())
        next.visibility = VISIBLE
        typing = next
        val picksDay = newKind == "date"
        if (picksDay) { keyboard(next, false); pickDay(next) }
        else if (opening || old != null || !next.isFocused) { next.requestFocus(); keyboard(next, true) }
        // The new one has the keyboard by now, so it doesn't go down and up again.
        old?.let { it.visibility = GONE; it.setText("") }
        requestLayout()
        say()
    }

    fun close() {
        val old = typing ?: return
        typing = null
        picker?.dismiss()
        picker = null
        keyboard(old, false)
        old.clearFocus()
        old.visibility = GONE
        old.setText("")
    }

    fun hideKeyboard() { typing?.let { keyboard(it, false) } }

    private fun keyboard(field: View, up: Boolean) {
        val manager = context.getSystemService(android.view.inputmethod.InputMethodManager::class.java)
        if (up) field.post { if (field === typing) manager.showSoftInput(field, 0) } else manager.hideSoftInputFromWindow(field.windowToken, 0)
    }

    /** The phone's owner wants other text. */
    fun relook() {
        for (each in listOf(draft, line)) each.look()
        requestLayout()
        if (isOpen) say()
    }

    /** Tells Blood what is typed, and how high that is. */
    fun say() {
        val field = typing ?: return
        field.typed()
        does.typed(if (kind == "decimal") field.text.toString().replace(DecimalFormatSymbols.getInstance().decimalSeparator, '.') else field.text.toString(), if (field === draft) draft.wants(place.width()) / resources.displayMetrics.density else 0f)
    }

    /** A day is picked and not typed. Whoever only looks at the day that the picker starts with means that one. */
    private fun pickDay(field: Field) {
        val day = try { LocalDate.parse(field.text) } catch (_: DateTimeParseException) { LocalDate.now() }
        fun pick(text: String) { if (field !== typing) return; field.setText(text); say() }
        picker = DatePickerDialog(context, { _, year, month, date -> pick(LocalDate.of(year, month + 1, date).toString()) }, day.year, day.monthValue - 1, day.dayOfMonth).apply {
            setButton(DatePickerDialog.BUTTON_NEUTRAL, "Clear") { _, _ -> pick("") }
            setOnDismissListener { if (picker === this) { picker = null; if (field === typing) does.key(Ev.ESCAPE) } }
            show()
        }
    }

    override fun onMeasure(w: Int, h: Int) = setMeasuredDimension(MeasureSpec.getSize(w), MeasureSpec.getSize(h))
    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        val field = typing ?: return
        field.measure(MeasureSpec.makeMeasureSpec(place.width(), MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(place.height(), MeasureSpec.EXACTLY))
        field.layout(place.left, place.top, place.right, place.bottom)
    }

    @SuppressLint("ViewConstructor")
    private inner class Field(context: Context, val long: Boolean) : EditText(context), TextWatcher {
        init {
            background = null
            setTextColor(grey(0xed))
            includeFontPadding = false
            minHeight = 0
            minimumHeight = 0
            isVerticalScrollBarEnabled = false
            val side = context.dp(12)
            if (long) { setPadding(side, side, side, side); gravity = Gravity.TOP or Gravity.START }
            else { setPadding(side, 0, side, 0); gravity = Gravity.CENTER_VERTICAL or Gravity.START }
            // A key isn't a password, so nothing should offer those.
            importantForAutofill = IMPORTANT_FOR_AUTOFILL_NO
            addTextChangedListener(this)
            setOnEditorActionListener { _, _, event -> if (event == null || event.action == KeyEvent.ACTION_DOWN) does.key(Ev.ENTER); true }
        }

        /** The words look like the ones around them. The lines of a field in a page are as far apart as Blood draws them. */
        fun look() {
            typeface = Fonts.regular(context)
            val size = 16 * context.textScale
            setTextSize(TypedValue.COMPLEX_UNIT_PX, context.dp(size))
            if (long) if (inPage) lineHeight = context.dp(size * 1.5f).toInt() else setLineSpacing(0f, 1.2f)
        }

        fun take(kind: String) {
            val plain = InputType.TYPE_CLASS_TEXT
            val exact = plain or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            inputType = when (kind) {
                "text" -> plain or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
                "secret" -> plain or InputType.TYPE_TEXT_VARIATION_PASSWORD
                "url" -> exact or InputType.TYPE_TEXT_VARIATION_URI
                "email" -> exact or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
                "person" -> plain or InputType.TYPE_TEXT_VARIATION_PERSON_NAME or InputType.TYPE_TEXT_FLAG_CAP_WORDS or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
                "name", "search" -> exact
                "number" -> InputType.TYPE_CLASS_NUMBER
                "decimal" -> InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL
                "date" -> InputType.TYPE_NULL
                else -> plain or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
            }
            // The page draws a day as a person writes it.
            val day = kind == "date"
            setTextColor(if (day) Color.TRANSPARENT else grey(0xed))
            isCursorVisible = !day
            isEnabled = !day
            imeOptions = EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_FLAG_NO_EXTRACT_UI or when (kind) {
                "text" -> EditorInfo.IME_ACTION_NONE or EditorInfo.IME_FLAG_NO_ENTER_ACTION
                "search" -> EditorInfo.IME_ACTION_SEARCH
                "url", "person" -> EditorInfo.IME_ACTION_NEXT
                else -> EditorInfo.IME_ACTION_DONE
            }
            keyListener?.let { if (kind == "decimal") keyListener = android.text.method.DigitsKeyListener.getInstance("0123456789-.,") }
        }

        /** How high it would be at this width with all of its text in sight. */
        fun wants(width: Int): Int {
            measure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED))
            val high = measuredHeight
            requestLayout()
            return high
        }

        /** Has a long secret run out at its left, where a dot would be cut in half. */
        fun typed() {
            val cut = kind == "secret" && paint.measureText("•") * length() > place.width() - paddingLeft - paddingRight
            isHorizontalFadingEdgeEnabled = cut
            setFadingEdgeLength(if (cut) context.dp(20) else 0)
        }

        override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) = Unit
        override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) = Unit
        override fun afterTextChanged(s: Editable) { if (this === typing) say() }

        /** What is pasted comes as plain text. */
        override fun onTextContextMenuItem(id: Int) = super.onTextContextMenuItem(if (id == android.R.id.paste) android.R.id.pasteAsPlainText else id)

        /** Return starts a new line in a message, so a keyboard with a Control key sends with both. */
        override fun onKeyDown(code: Int, event: KeyEvent): Boolean {
            if (code == KeyEvent.KEYCODE_ENTER && long && event.isCtrlPressed) { does.key(Ev.ENTER); return true }
            if (code == KeyEvent.KEYCODE_ESCAPE) { does.key(Ev.ESCAPE); return true }
            return super.onKeyDown(code, event)
        }
    }
}
