package dev.drevan.one.v2

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.SystemClock
import android.util.Log
import android.view.Choreographer
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.Surface
import android.view.TextureView
import android.view.VelocityTracker
import android.view.View
import android.view.ViewOutlineProvider
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import androidx.activity.BackEventCompat
import androidx.activity.OnBackPressedCallback
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.nio.ByteBuffer
import java.util.concurrent.CompletableFuture
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.ln
import kotlin.math.pow
import kotlin.math.roundToInt

/** The screen that Blood draws on, and all that Android does around it: frames, fingers, the keyboard, and pages that slide. `OneIOSController.m` does the same for the iPhone. Lengths are in points as Blood has them, unless a name ends in `Px`. */
@SuppressLint("ViewConstructor")
internal class Stage(context: Context, private val phone: Long, private val save: (ByteArray) -> Unit) : FrameLayout(context), TextureView.SurfaceTextureListener, Choreographer.FrameCallback, Fields.Does, Session.Screen {
    lateinit var session: Session
    /** What Blood kept from last time, and what it asks for by a URL. */
    var kept = ""
    lateinit var asked: (String) -> Unit

    private val d get() = resources.displayMetrics.density
    private val still get() = !ValueAnimator.areAnimatorsEnabled()

    // --- Views ---

    /** What Blood draws. It always reaches to the end of the screen, also behind the keyboard, so nothing in it is ever stretched. */
    private val page = object : TextureView(context) {
        lateinit var reader: Reader
        override fun dispatchHoverEvent(event: MotionEvent) = reader.dispatchHoverEvent(event) || super.dispatchHoverEvent(event)
    }
    private val reader = Reader(page) { id -> send(Ev.READER, 1, id.toInt(), (id ushr 32).toInt()) }
    private val fields = Fields(context, this)
    /** Where in a page this is, at the right edge while it scrolls. */
    private val thumb = View(context)
    /** A picture of the page that a sheet is over. */
    private var behind: FrameLayout? = null
    /** How many sheets are open. */
    private var sheets = 0

    /** What the system lies over: its bars, and the keyboard. */
    private var bars = Insets.NONE
    private var keyboardPx = 0
    private var gliding = false
    /** Where the fields show. */
    private val roomPx = Rect()

    init {
        setBackgroundColor(Color.BLACK)
        page.reader = reader
        page.surfaceTextureListener = this
        page.isFocusable = false
        page.setOnTouchListener { _, event -> touched(event) }
        page.setOnGenericMotionListener { _, event -> rolled(event) }
        ViewCompat.setAccessibilityDelegate(page, reader)
        thumb.background = GradientDrawable().apply { setColor(0x59ffffff); cornerRadius = context.dp(1.5f) }
        thumb.alpha = 0f
        for (view in listOf(page, fields, thumb)) addView(view)
        ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
            bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val now = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            if (!gliding) keyboardPx = now
            keyboardIs(insets.isVisible(WindowInsetsCompat.Type.ime()))
            requestLayout()
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.setWindowInsetsAnimationCallback(this, object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_STOP) {
            override fun onPrepare(animation: WindowInsetsAnimationCompat) { if (animation.typeMask and WindowInsetsCompat.Type.ime() != 0) gliding = true }
            /** The keyboard moves, so the page ends where its top is, drawn anew for each height on the way. */
            override fun onProgress(insets: WindowInsetsCompat, running: MutableList<WindowInsetsAnimationCompat>): WindowInsetsCompat {
                if (gliding) { keyboardPx = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom; resize(); flush() }
                return insets
            }
            override fun onEnd(animation: WindowInsetsAnimationCompat) {
                if (animation.typeMask and WindowInsetsCompat.Type.ime() == 0) return
                gliding = false
                keyboardPx = ViewCompat.getRootWindowInsets(this@Stage)?.getInsets(WindowInsetsCompat.Type.ime())?.bottom ?: 0
                resize()
            }
        })
    }

    // --- Where everything is ---

    private val topPx get() = bars.top + if (sheets > 0) context.dp(GAP) else 0
    /** The part of the page above the keyboard. */
    private val shownPx get() = height - keyboardPx - topPx
    private var heights = json()

    /** How high the page is without a keyboard, and how much of that the system's own bar lies over: lists run under it. */
    private fun measured() = json("full_h" to ((height - topPx) / d).roundToInt(), "home_h" to (bars.bottom / d).roundToInt())

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        super.onLayout(changed, left, top, right, bottom)
        val (from, to) = bars.left to width - bars.right
        page.measure(exactly(to - from), exactly(height - bars.top))
        page.layout(from, topPx, to, topPx + height - bars.top)
        if (roomPx.isEmpty) roomPx.set(0, 0, width, height)
        placeFields()
        behind?.let { it.measure(exactly(to - from), exactly(height - bars.top)); it.layout(from, bars.top, to, height) }
        resize()
        val now = measured()
        if (introduced && now.toString() != heights.toString()) { heights = now; session.news(now) }
    }
    private fun exactly(px: Int) = MeasureSpec.makeMeasureSpec(maxOf(px, 0), MeasureSpec.EXACTLY)
    private fun placeFields() { fields.measure(exactly(roomPx.width()), exactly(roomPx.height())); fields.layout(roomPx.left, roomPx.top, roomPx.right, roomPx.bottom) }

    /** The phone was turned, or its window has another size. Blood draws everything anew, but a picture of the page as it was fits nowhere. */
    override fun onSizeChanged(w: Int, h: Int, oldW: Int, oldH: Int) {
        super.onSizeChanged(w, h, oldW, oldH)
        if (oldW == 0) return
        stopCoasting()
        endTurn()
        hideThumb()
        dropLifted()
        roomPx.setEmpty()
        if (sheets > 0) { val open = sheets; sheets = 0; post { setSheets(open, null) } }
    }

    override fun onConfigurationChanged(now: Configuration) {
        super.onConfigurationChanged(now)
        if (introduced) session.news(session.look())
        fields.relook()
        glassed()
        requestLayout()
    }

    // --- Frames ---

    /** The surface of [page], while there is one. Text can't be measured without. */
    private var glass: Surface? = null
    private var glassW = 0
    private var glassH = 0
    private var running = false
    private var introduced = false
    /** Blood wants a frame, it drew one that isn't shown yet, it may have something to say, and there is a callback for the next frame. */
    private var wants = false
    private var dirty = false
    private var talks = false
    private var posted = false
    private var clock = 0L
    private var toldW = -1f
    private var toldH = -1f

    /** The images that the screens name, read while the rest starts, and then their numbers on the graphics card. */
    private val pictures = CompletableFuture.supplyAsync {
        (context.assets.list("marks") ?: emptyArray()).map { file -> file.removeSuffix(".png") to context.assets.open("marks/$file").use { BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inScaled = false })!! } }
    }
    private var marks: ByteArray? = null

    override fun onSurfaceTextureAvailable(texture: SurfaceTexture, w: Int, h: Int) {
        glass = Surface(texture)
        glassW = w
        glassH = h
        glassed()
        if (!Native.fonts(phone)) Log.e("one", "Some fonts are missing")
        if (marks == null) marks = pictures.join().joinToString("\n") { (name, picture) -> "$name ${upload(picture)}" }.toByteArray()
        toldW = -1f
        if (!introduced) {
            introduced = true
            heights = measured()
            session.introduce(kept, heights)
            waiting?.invoke()
            waiting = null
        }
        resize()
        dirty = true
        wake()
    }
    override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, w: Int, h: Int) { glassW = w; glassH = h; glassed(); dirty = true; wake() }
    override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
        Native.window(phone, null, 0, 0, d)
        glass?.release()
        glass = null
        endTurn()
        return true
    }
    override fun onSurfaceTextureUpdated(texture: SurfaceTexture) { if (turnWay != 0 && turning != null) post(slide) }
    private fun glassed() { if (glass != null && !Native.window(phone, glass, glassW, glassH, d)) Log.e("one", "There is no way to draw on this phone") }

    /** Puts a picture on the graphics card and answers with its number there, or 0. */
    fun upload(picture: Bitmap): Int {
        val pixels = ByteBuffer.allocateDirect(picture.width * picture.height * 4)
        picture.copyPixelsToBuffer(pixels)
        return Native.image(phone, 0, pixels, picture.width, picture.height)
    }

    /** Does [then] once Blood had its first news. */
    fun onceThere(then: () -> Unit) { if (introduced) then() else waiting = then }
    private var waiting: (() -> Unit)? = null

    fun start() { running = true; if (glass != null) wake() }
    fun stop() {
        dropFinger()
        stopCoasting()
        endTurn()
        running = false
        talk()
    }

    override fun wake() { wants = true; next() }
    private fun next() { if (!posted && running && glass != null) { posted = true; Choreographer.getInstance().postFrameCallback(this) } }

    override fun doFrame(time: Long) {
        posted = false
        if (!running || glass == null) return
        coast()
        if (wants) tick()
        flush()
        if (wants || dirty || speed != 0f) next()
    }
    private fun tick() { wants = false; send(Ev.TICK, 0, floor(page.width / d).toInt() * 16, floor(shownPx / d).toInt() * 16) }
    /** Does what follows from what happened, and only then shows it: the page under a sheet must not flash by. */
    private fun flush() {
        if (talks) talk()
        if (!dirty || glass == null || !running) return
        dirty = !Native.show(phone, marks ?: return)
        reader.drew()
    }

    private fun resize() {
        val (w, h) = floor(page.width / d) to floor(shownPx / d)
        if (glass == null || w == toldW && h == toldH || w <= 0 || h <= 0) return
        if (send(Ev.RESIZE, 0, w.toInt() * 16, h.toInt() * 16)) { toldW = w; toldH = h }
    }

    /** False when Blood can't take it now. */
    private fun send(kind: Int, mods: Int = 0, a: Int = 0, b: Int = 0, text: ByteArray? = null): Boolean {
        if (!running || glass == null) return false
        clock = maxOf(clock, System.nanoTime())
        said = Native.event(phone, kind, mods, a, b, clock, still, text)
        if (said and Native.DREW != 0L) dirty = true
        if (said and Native.WANTS_FRAME != 0L) wants = true
        if (said and Native.SNAPSHOT != 0L) Native.words(phone, Native.Words.SNAPSHOT)?.let(save)
        talks = true
        next()
        return true
    }
    /** What Blood answered to the last event. */
    private var said = 0L

    // --- What Blood says ---

    override fun tell(json: ByteArray): Boolean {
        if (!Native.tell(phone, json)) return false
        talks = true
        wake()
        return true
    }
    override fun reads() = (jsonOf(Native.words(phone, Native.Words.READS)) as? org.json.JSONArray)?.let { all -> (0 until all.length()).map { all.getString(it) } } ?: emptyList()
    override val busy get() = Native.ask(phone, Native.Asks.BUSY)

    /** Asks Blood for everything that it wants done. */
    private fun talk() {
        talks = false
        if (!introduced) return
        var acts = false
        while (true) {
            val request = objectOf(Native.words(phone, Native.Words.ACTION) ?: break) ?: continue
            // A light tap under the finger for what a person sends, stops, allows or takes back. The first part of a `key` says what it is.
            if (textIn(request, "key")?.substringBefore("/") in FELT) bump()
            session.take(request)
            acts = true
        }
        if (acts) session.post()
        val way = Native.turn(phone)
        if (way != 0) turn(way)
        // Without any motion there is no turn.
        else if (leaving == null && turning == null) setSheets(Native.sheets(phone), null)
        showThumb()
        placeField()
        session.readIfOther()
        back.isEnabled = Native.ask(phone, Native.Asks.DEEP) || Native.ask(phone, Native.Asks.EDITS)
        while (true) { val url = Native.words(phone, Native.Words.URL)?.decodeToString() ?: break; post { asked(url) } }
    }

    /** Nobody can press Undo any more, so what waited for that goes out now. */
    fun leave() { session.news("background" to true); talk() }

    fun bump() { performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY) }
    override fun buzz() { performHapticFeedback(if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.REJECT else HapticFeedbackConstants.LONG_PRESS) }

    /** Shows how far down the page is, until a moment after it was last moved. */
    private fun showThumb() {
        val at = objectOf(Native.words(phone, Native.Words.THUMB)) ?: return
        val (x, y) = page.right - context.dp(6) to page.top + context.dp(at.real("y")).toInt()
        thumb.measure(exactly(context.dp(3)), exactly(context.dp(at.real("h")).toInt()))
        thumb.layout(x, y, x + thumb.measuredWidth, y + thumb.measuredHeight)
        thumb.animate().cancel()
        thumb.alpha = 1f
        thumb.animate().alpha(0f).setStartDelay(600).setDuration(300)
    }
    private fun hideThumb() { thumb.animate().cancel(); thumb.alpha = 0f }

    // --- Typing ---

    /** Which text the field was given, or 0 while there is none; see `phone_field` in `phone.blood`. */
    private var draft = 0
    /** Blood wasn't there to take the last thing typed. */
    private var unsent = false
    private var keyboard = false

    private fun placeField() {
        val field = objectOf(Native.words(phone, Native.Words.FIELD))
        if (field == null) {
            // Under a sheet that a finger holds there is no field, but the sheet may come back.
            if (draft == 0 || fields.alpha == 0f) return
            draft = 0
            unsent = false
            fields.close()
            return
        }
        // A field of an app only shows in the part of the page that scrolls, and any other one on the whole screen.
        val part = field.optJSONObject("page")
        val room = if (part == null) Rect(0, 0, width, height) else placePx(0f, part.real("y"), page.width / d, part.real("h"))
        if (room != roomPx) { roomPx.set(room); placeFields(); requestLayout() }
        fields.move(placePx(field.real("x"), field.real("y"), field.real("w"), field.real("h")).apply { offset(-roomPx.left, -roomPx.top) })
        val id = field.optInt("id")
        if (id != draft) {
            draft = id
            fields.open(textIn(field, "kind") ?: "", textIn(field, "label") ?: "", Native.words(phone, Native.Words.DRAFT)?.decodeToString() ?: "", part != null)
        } else if (unsent) fields.say()
    }
    /** Where on the screen something of the page is. */
    private fun placePx(x: Float, y: Float, w: Float, h: Float) = RectF(x * d, y * d, (x + w) * d, (y + h) * d).run { offset(page.left.toFloat(), page.top.toFloat()); Rect(left.roundToInt(), top.roundToInt(), right.roundToInt(), bottom.roundToInt()) }
    fun placePx(at: JSONObject) = placePx(at.real("x"), at.real("y"), at.real("w"), at.real("h"))
    /** The page itself on the screen. */
    val pagePx get() = Rect(page.left, page.top, page.right, minOf(page.bottom, height))

    override fun typed(text: String, height: Float) {
        if (draft == 0) return
        unsent = !send(Ev.COMMIT, 0, draft, (minOf(height, 1000f) * 16).toInt(), text.toByteArray())
        wake()
    }
    override fun key(key: Int) { send(Ev.KEY, 0, key) }

    /** Someone put the keyboard away by itself, so nothing is typed any more. While another window is in front it only waits. */
    private fun keyboardIs(up: Boolean) {
        val was = keyboard
        keyboard = up
        if (was && !up && draft != 0 && running && hasWindowFocus() && leaving == null) key(Ev.ESCAPE)
    }
    val isSettled get() = !gliding && !fields.isOpen

    // --- Pictures of the screen ---

    private class Cover(context: Context, picture: Bitmap) : ImageView(context) {
        init { setImageBitmap(picture); scaleType = ScaleType.FIT_XY; importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS }
    }
    private fun pageBitmap(): Bitmap? = if (glass == null || page.width <= 0 || page.height <= 0) null else page.getBitmap(Bitmap.createBitmap(page.width, page.height, Bitmap.Config.ARGB_8888))

    /** All that is on screen now. Android can't draw what is on the graphics card into a picture, so this puts it together. */
    private fun screenBitmap(): Bitmap? {
        val shown = pageBitmap() ?: return null
        val all = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(all)
        canvas.drawColor(Color.BLACK)
        fun draw(view: View) { canvas.save(); canvas.translate(view.left.toFloat(), view.top.toFloat()); canvas.concat(view.matrix); view.draw(canvas); canvas.restore() }
        behind?.let(::draw)
        canvas.save()
        if (sheets > 0) canvas.clipPath(Path().apply { val r = context.dp(CORNER.toFloat()); addRoundRect(RectF(page.left.toFloat(), page.top.toFloat(), page.right.toFloat(), height + r), r, r, Path.Direction.CW) })
        canvas.drawBitmap(shown, page.left.toFloat(), page.top.toFloat(), null)
        canvas.restore()
        draw(fields)
        return all
    }
    /** Only the sheet, down to the end of the screen, as it lies there. */
    private fun sheetCover(): View? {
        val all = screenBitmap() ?: return null
        val part = Bitmap.createBitmap(all, page.left, page.top, page.width, height - page.top)
        return Cover(context, part).also { it.setBackgroundColor(grey(0x16)); edge(it, false); addView(it, LayoutParams(part.width, part.height).apply { leftMargin = page.left; topMargin = page.top }) }
    }
    private fun cover(picture: Bitmap) = Cover(context, picture).also { addView(it, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)) }

    /** The outline of a sheet, which shows where it ends. */
    private fun edge(view: View, all: Boolean) {
        view.outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(view: View, outline: Outline) { val r = context.dp(CORNER); outline.setRoundRect(0, 0, view.width, view.height + if (all) 0 else r, r.toFloat()) }
        }
        view.clipToOutline = true
    }

    // --- Pages that slide ---

    /** A picture of the page that a finger slides away, over the page before it. */
    private var leaving: View? = null
    private var leavesDown = false
    /** The same while pages slide by themselves, and the sheet that closes, while it slides down. */
    private var turning: View? = null
    private var sinking: View? = null
    /** Which way the new page comes in, until its first frame is there. */
    private var turnWay = 0
    private var motion: ValueAnimator? = null
    /** Until when the page takes no touches that began before that. */
    private var deafUntil = 0L
    private val slide = Runnable { slide() }

    /** Slides from the page on screen to the one that Blood hasn't shown yet. An opened page comes in from the right over the old one, and a closed one leaves the same way. A sheet does it from below. */
    private fun turn(way: Int) {
        endTurn()
        // A second tap was meant for the page that goes, so the new one takes none yet.
        deafUntil = SystemClock.uptimeMillis() + DEAF
        val now = Native.sheets(phone)
        val old = if (leaving != null || !running) null else screenBitmap()
        // The first sheet has the page it opens over behind it. The next one lies over the first, in the same place.
        if (old == null || still) { setSheets(now, old); wake(); return }
        // Only the sheet itself goes down.
        if (way == DOWN && sheets > 0) sinking = sheetCover()
        turning = cover(old)
        hideThumb()
        setSheets(now, old.takeIf { way == UP })
        turnWay = way
        tick()
    }

    /** The new page is there under its cover, so both can start to slide. */
    private fun slide() {
        val old = turning ?: return
        val way = turnWay
        if (way == 0) return
        turnWay = 0
        val sheet = way == UP || way == DOWN
        val closes = way == BACK || way == DOWN
        val far = (if (sheet) height else width).toFloat()
        val under = if (sheet) 0f else -far * UNDER
        var goes = old
        val sinks = sinking
        if (sheet && closes && sinks != null) {
            // The new page is drawn by now, so the picture that covered it can go.
            sinks.bringToFront()
            removeView(old)
            goes = sinks
        } else if (!closes) { removeView(old); addView(old, indexOfChild(page)) }
        val moves = ArrayList<(Float) -> Unit>()
        fun move(view: View, from: Float, to: Float) { moves += { part -> val at = from + (to - from) * part; if (sheet) view.translationY = at else view.translationX = at } }
        if (sheet && closes) {
            // The page behind comes forward again.
            if (sheets == 0) {
                edge(page, true)
                page.pivotX = page.width / 2f
                page.pivotY = 0f
                moves += { part -> page.scaleX = SHRINK + (1 - SHRINK) * part; page.scaleY = page.scaleX; page.alpha = DIM + (1 - DIM) * part }
            }
        } else move(page, if (closes) under else far, 0f)
        if (!sheet || closes) move(goes, 0f, if (closes) far else under)
        if (sheet && !closes) {
            // `behind` has the same picture, and goes back while the sheet comes.
            behind?.takeIf { sheets == 1 }?.let { back -> removeView(old); moves += { part -> put(back, 1 - part) } }
            // What is typed in lies over the page, and comes up with it.
            move(fields, far, 0f)
        }
        val spring = if (sheet) SHEET_SPRING else PAGE_SPRING
        for (each in moves) each(0f)
        motion = ValueAnimator.ofFloat(0f, SETTLED / spring).apply {
            duration = (SETTLED / spring * 1000).toLong()
            interpolator = null
            // As quick as can be without going past its end.
            addUpdateListener { val t = it.animatedValue as Float * spring; val part = if (it.animatedFraction == 1f) 1f else 1 - (1 + t) * exp(-t); for (each in moves) each(part) }
            addListener(object : AnimatorListenerAdapter() { override fun onAnimationEnd(animation: Animator) { if (turning === old) endTurn() } })
            start()
        }
    }

    private fun endTurn() {
        val old = turning
        turning = null
        turnWay = 0
        motion?.let { motion = null; it.cancel() }
        // The page is in its place, so the next tap is meant for it.
        deafUntil = 0
        old?.let(::removeView)
        sinking?.let(::removeView)
        sinking = null
        for (view in listOf(page, fields)) { view.translationX = 0f; view.translationY = 0f; view.scaleX = 1f; view.scaleY = 1f }
        page.alpha = 1f
        behind?.let { put(it, 0f) }
        shapePage()
    }

    /** Makes the page as high as a page or a sheet is. [over] is a picture of the whole screen from before the first sheet. */
    private fun setSheets(now: Int, over: Bitmap?) {
        val was = sheets > 0
        sheets = now
        if (was == now > 0) return
        behind?.let(::removeView)
        behind = null
        if (now > 0) {
            val back = FrameLayout(context)
            back.setBackgroundColor(grey(0x1c))
            back.importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            edge(back, false)
            back.foreground = GradientDrawable().apply { setStroke(context.dp(1), grey(0x29)); val r = context.dp(CORNER.toFloat()); cornerRadii = floatArrayOf(r, r, r, r, 0f, 0f, 0f, 0f) }
            // It shrinks towards the middle of its top.
            back.pivotX = (width - bars.left - bars.right) / 2f
            back.pivotY = 0f
            if (over != null) back.addView(Cover(context, over), LayoutParams(width, height).apply { leftMargin = -bars.left; topMargin = -bars.top })
            put(back, 0f)
            addView(back, indexOfChild(page))
            behind = back
        }
        shapePage()
        requestLayout()
        // The next frame is for the new height already.
        page.offsetTopAndBottom(topPx - page.top)
        resize()
    }
    /** How far the page behind a sheet is on its way to the front: 0 is behind, and 1 where the page itself is. */
    private fun put(back: View, part: Float) {
        back.scaleX = SHRINK + (1 - SHRINK) * part
        back.scaleY = back.scaleX
        (back as FrameLayout).getChildAt(0)?.alpha = DIM + (1 - DIM) * part
    }
    private fun shapePage() { if (sheets > 0) edge(page, false) else page.clipToOutline = false }

    /** The page or the sheet starts to follow a finger, and the one before it shows underneath. */
    private fun beginLeaving(down: Boolean) {
        endTurn()
        hideThumb()
        // A sheet that comes back still has its keyboard, so that stays until the sheet is gone.
        if (!down) fields.hideKeyboard()
        val picture = if (down) sheetCover() else screenBitmap()?.let(::cover)
        leaving = picture ?: return
        leavesDown = down
        if (down) fields.alpha = 0f else picture.elevation = context.dp(12f)
        // The page behind the only sheet is there already, as a picture.
        if (isLast) page.alpha = 0f else session.news("peek" to true)
    }
    private val isLast get() = leavesDown && sheets == 1 && behind != null
    private val farPx get() = (if (leavesDown) height else width).toFloat()

    private fun putLeaving(px: Float) {
        val by = px.coerceIn(0f, farPx)
        leaving?.let { if (leavesDown) it.translationY = by else it.translationX = by }
        if (isLast) behind?.let { put(it, by / farPx) }
    }

    /** The finger let go at [speed] pixels per second. */
    private fun endLeaving(gone: Boolean, speed: Float) {
        val picture = leaving ?: return
        val from = if (leavesDown) picture.translationY else picture.translationX
        val to = if (gone) farPx else 0f
        val time = if (still) 0f else (abs(to - from) / maxOf(abs(speed), context.dp(900f))).coerceIn(0.08f, 0.3f)
        val last = isLast
        ValueAnimator.ofFloat(from, to).apply {
            duration = (time * 1000).toLong()
            interpolator = DecelerateInterpolator()
            addUpdateListener { putLeaving(it.animatedValue as Float) }
            addListener(object : AnimatorListenerAdapter() { override fun onAnimationEnd(animation: Animator) = left(picture, gone, last) })
            start()
        }
    }
    private fun left(picture: View, gone: Boolean, last: Boolean) {
        if (gone || !last) session.news(if (gone) "back" to true else "peek" to false)
        val front = behind.takeIf { last && gone }
        if (front != null) {
            // It is the page now, until the page itself is drawn under it.
            behind = null
            front.clipToOutline = false
            front.foreground = null
            front.bringToFront()
        }
        page.alpha = 1f
        if (gone && leavesDown) setSheets(Native.sheets(phone), null)
        // The picture stays until Blood has drawn what goes in its place.
        postDelayed({
            front?.let(::removeView)
            removeView(picture)
            if (leaving === picture) leaving = null
            fields.alpha = 1f
            talks = true
            next()
        }, 67)
    }

    /** Android's own way back, with a swipe from either edge or a button. */
    val back = object : OnBackPressedCallback(false) {
        /** Whether Android began it with a swipe that this follows. */
        private var follows = false
        private val edits get() = Native.ask(phone, Native.Asks.EDITS)
        override fun handleOnBackStarted(backEvent: BackEventCompat) {
            if (leaving != null || !running || edits) return
            dropFinger()
            stopCoasting()
            beginLeaving(sheets > 0)
            follows = leaving != null
        }
        // The page gives way a little, and goes when the finger lets go.
        override fun handleOnBackProgressed(backEvent: BackEventCompat) { if (follows) putLeaving(backEvent.progress * farPx * if (leavesDown) 0.15f else 0.3f) }
        override fun handleOnBackCancelled() { if (follows) endLeaving(false, 0f); follows = false }
        override fun handleOnBackPressed() {
            // No page leaves when Home stops being arranged.
            if (!follows && edits) { session.news("back" to true); return }
            if (!follows) { if (leaving != null) return; stopCoasting(); beginLeaving(sheets > 0) }
            follows = false
            endLeaving(true, context.dp(1600f))
        }
    }

    // --- Fingers ---

    private enum class Drag { NONE, PRESS, SCROLL, SLIDE, LOWER, BLOOD, SPENT }
    private var drag = Drag.NONE
    private var downX = 0f
    private var downY = 0f
    private var lastX = 0f
    private var lastY = 0f
    /** This finger stopped a page that moved, so it presses nothing. */
    private var stopped = false
    private var pace: VelocityTracker? = null
    /** How fast the page coasts in points per second, what was too little to send, and when it last moved. */
    private var speed = 0f
    private var rest = 0f
    private var coasted = 0L
    private fun fine(px: Float) = (px / d * 16).roundToInt()

    /** Opens the menu of what the finger stays on, such as a message or an icon. Only Blood knows whether that has one. A button that is held still works. */
    private val hold = Runnable {
        if (drag != Drag.PRESS || !Native.holds(phone, fine(lastX), fine(lastY))) return@Runnable
        drag = Drag.SPENT
        send(Ev.HOLD, 0, fine(lastX), fine(lastY))
    }

    private fun touched(event: MotionEvent): Boolean {
        val (x, y) = event.x to event.y
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                dropFinger()
                if (leaving != null || event.eventTime < deafUntil) return false
                downX = x; downY = y; lastX = x; lastY = y
                pace = VelocityTracker.obtain()
                // Only what moves is caught by the finger. The bar at the top and the buttons under a page stand still, so a tap there is meant for them.
                stopped = speed != 0f && Native.coasts(phone, fine(x), fine(y))
                stopCoasting()
                drag = Drag.PRESS
                if (send(Ev.DOWN, 0, fine(x), fine(y)) && said and Native.DRAGGING != 0L) drag = Drag.BLOOD
                if (!stopped) postDelayed(hold, HOLD)
            }
            MotionEvent.ACTION_MOVE -> moved(x, y)
            MotionEvent.ACTION_UP -> { moved(x, y); released(x, y) }
            MotionEvent.ACTION_CANCEL -> dropFinger()
        }
        // Offsets of the page don't count as speed: it stands still while a finger is on it.
        pace?.addMovement(event)
        return true
    }

    private fun moved(x: Float, y: Float) {
        var (dx, dy) = x - lastX to y - lastY
        val (farX, farY) = x - downX to y - downY
        if (drag == Drag.PRESS && hypot(farX, farY) > SLOP * d) {
            removeCallbacks(hold)
            drag = when {
                farY > abs(farX) && Native.ask(phone, Native.Asks.LOWERS) -> Drag.LOWER
                // A finger on its way up or down is never taken for a sideways one.
                abs(farX) > abs(farY) * 2 && Native.ask(phone, Native.Asks.SLIDES) -> Drag.SLIDE
                else -> Drag.SCROLL
            }
            send(Ev.BLUR, 0, fine(downX), fine(downY))
            // What the finger did until now counts too.
            dx = farX
            dy = farY
            if (drag == Drag.LOWER) { beginLeaving(true); if (leaving == null) drag = Drag.SPENT }
        }
        when (drag) {
            Drag.BLOOD -> send(Ev.MOVE, 0, fine(x), fine(y))
            Drag.SCROLL -> { val by = fine(dy); if (by != 0) send(Ev.SCROLL, 0, 0, by); lastY += by * d / 16; lastX = x; return }
            Drag.SLIDE -> { val by = fine(dx); if (by != 0) send(Ev.SLIDE, 0, by); lastX += by * d / 16; lastY = y; return }
            Drag.LOWER -> putLeaving(farY)
            else -> Unit
        }
        lastX = x
        lastY = y
    }

    private fun released(x: Float, y: Float) {
        val was = drag
        drag = Drag.NONE
        removeCallbacks(hold)
        val at = pace
        pace = null
        at?.computeCurrentVelocity(1000)
        val (vx, vy) = (at?.xVelocity ?: 0f) / d to (at?.yVelocity ?: 0f) / d
        at?.recycle()
        when (was) {
            Drag.PRESS -> send(if (stopped) Ev.BLUR else Ev.UP, 0, fine(x), fine(y))
            Drag.BLOOD -> send(Ev.UP, 0, fine(x), fine(y))
            Drag.SCROLL -> {
                send(Ev.LIFT)
                if (abs(vy) >= COAST_FROM) { speed = vy.coerceIn(-COAST_MOST, COAST_MOST); rest = 0f; coasted = System.nanoTime(); next() }
            }
            Drag.SLIDE -> send(Ev.SLIDE, 0, vx.roundToInt(), 1)
            Drag.LOWER -> endLeaving(vy > -200 && (y - downY > farPx * 0.25f || vy > 600), vy * d)
            Drag.NONE, Drag.SPENT -> Unit
        }
    }

    /** The system took the finger, or the app left the screen. */
    private fun dropFinger() {
        val was = drag
        drag = Drag.NONE
        removeCallbacks(hold)
        pace?.recycle()
        pace = null
        when (was) {
            Drag.PRESS, Drag.BLOOD -> send(Ev.BLUR, 0, fine(lastX), fine(lastY))
            Drag.SCROLL -> send(Ev.LIFT)
            Drag.SLIDE -> if (!send(Ev.SLIDE, 0, 0, 2)) session.news("interrupted" to true)
            Drag.LOWER -> endLeaving(false, 0f)
            Drag.NONE, Drag.SPENT -> Unit
        }
    }

    /** Lets the page go on after the finger, by the clock, so a slow frame or a faster screen changes nothing. */
    private fun coast() {
        if (speed == 0f) return
        val now = System.nanoTime()
        val time = ((now - coasted) / 1e9f).coerceIn(0f, 0.05f)
        coasted = now
        val left = speed * COAST_KEEPS.pow(time * 60)
        val by = (left - speed) / (ln(COAST_KEEPS) * 60) + rest
        speed = left
        val step = (by * 16).toInt()
        rest = by - step / 16f
        // How far the page goes past its end depends on its speed there, not on how long this frame took.
        if (step != 0) send(Ev.SCROLL, Ev.COASTING, speed.roundToInt(), step)
        if (abs(speed) < COAST_TO) stopCoasting()
    }
    fun stopCoasting() { speed = 0f }

    /** The wheel of a mouse is a finger that moves up or down and lets go. */
    private fun rolled(event: MotionEvent): Boolean {
        if (event.actionMasked != MotionEvent.ACTION_SCROLL || drag != Drag.NONE || leaving != null) return false
        val by = event.getAxisValue(MotionEvent.AXIS_VSCROLL) * android.view.ViewConfiguration.get(context).scaledVerticalScrollFactor
        stopCoasting()
        send(Ev.DOWN, 0, fine(event.x), fine(event.y))
        send(Ev.BLUR, 0, fine(event.x), fine(event.y))
        send(Ev.SCROLL, 0, 0, fine(by))
        send(Ev.LIFT)
        return true
    }

    /** A tap over the page, next to the clock, goes to its top. */
    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_UP && event.y < page.top && event.eventTime - event.downTime < HOLD) { stopCoasting(); send(Ev.TOP) }
        return event.y < page.top || event.actionMasked != MotionEvent.ACTION_DOWN
    }

    // --- What a menu is about ---

    private var lifted: View? = null

    /** Shows what a menu is about over the page, a little larger and lighter. */
    fun lift(at: JSONObject) {
        dropLifted()
        val box = placePx(at)
        if (!box.intersect(pagePx)) return
        val all = pageBitmap() ?: return
        val up = Cover(context, Bitmap.createBitmap(all, box.left - page.left, box.top - page.top, box.width(), box.height()))
        val round = context.dp(at.real("r"))
        up.outlineProvider = object : ViewOutlineProvider() { override fun getOutline(view: View, outline: Outline) = outline.setRoundRect(0, 0, view.width, view.height, round) }
        up.clipToOutline = true
        up.foreground = GradientDrawable().apply { setColor(0x1affffff) }
        addView(up, indexOfChild(page) + 1, LayoutParams(box.width(), box.height()).apply { leftMargin = box.left; topMargin = box.top })
        lifted = up
        if (still) return
        val larger = 1 + context.dp(6f) / maxOf(box.width(), box.height())
        up.animate().scaleX(larger).scaleY(larger).setDuration(250).setInterpolator(DecelerateInterpolator())
    }
    fun dropLifted() {
        val up = lifted ?: return
        lifted = null
        up.animate().scaleX(1f).scaleY(1f).setDuration(if (still) 0 else 200).withEndAction { removeView(up) }
    }

    private companion object {
        val FELT = listOf("channel", "send", "answer", "approve", "stop", "grant", "secret", "undo")
        /** What `phone_turn` answers; see `phone.blood`. */
        const val BACK = 2
        const val UP = 3
        const val DOWN = 4
        /** How quick the springs of pages and of sheets are, which have further to go, and when they are as good as still. */
        const val PAGE_SPRING = 30f
        const val SHEET_SPRING = 22.36f
        const val SETTLED = 9.5f
        /** How far under the top of its page a sheet starts, so that the page shows behind it, how much smaller and darker the page is there, and the corners of both. */
        const val GAP = 10
        const val SHRINK = 0.92f
        const val DIM = 0.45f
        const val CORNER = 20
        /** How far the page underneath moves, as a part of its width, and the longest a new page takes no touches, in ms. */
        const val UNDER = 0.3f
        const val DEAF = 250L
        /** How far a finger moves before it isn't a tap, and how long one stays before it asks for a menu. */
        const val SLOP = 7f
        const val HOLD = 500L
        /** What is left of a page's speed after a 60th of a second, the speeds at which it starts and stops to coast, and the fastest it goes. */
        const val COAST_KEEPS = 0.967f
        const val COAST_FROM = 80f
        const val COAST_TO = 15f
        const val COAST_MOST = 8000f
    }
}
