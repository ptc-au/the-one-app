package dev.drevan.one.v2

import android.content.Context
import android.view.Surface
import java.nio.ByteBuffer

/** The screens, which `shell-android` draws; its `native/bridge.c` has the other side of this. Main thread only, except for the last few. */
internal object Native {
    init { System.loadLibrary("one") }

    /** Answers with a number for all the others, or 0. [saved] is what [Words.SNAPSHOT] gave last time. Without [encoded] colours mix in linear light, as on the iPhone. */
    @JvmStatic external fun open(context: Context, saved: ByteArray?, encoded: Boolean, clear: Boolean): Long
    @JvmStatic external fun close(phone: Long)
    @JvmStatic external fun window(phone: Long, surface: Surface?, w: Int, h: Int, density: Float): Boolean
    @JvmStatic external fun fonts(phone: Long): Boolean
    /** Answers with [WANTS_FRAME] and the like. Draws, but shows nothing yet. */
    @JvmStatic external fun event(phone: Long, kind: Int, mods: Int, a: Int, b: Int, now: Long, still: Boolean, text: ByteArray?): Long
    /** Shows what was drawn last. False when that must be done again. [marks] has a line for each image of the app itself, as `one-agent 12`. */
    @JvmStatic external fun show(phone: Long, marks: ByteArray): Boolean
    /** Puts a picture on the graphics card, in the place of [id] unless that is 0, and answers with its number. That is 0 when there is no room. */
    @JvmStatic external fun image(phone: Long, id: Int, pixels: ByteBuffer, w: Int, h: Int): Int
    @JvmStatic external fun unload(phone: Long, id: Int)
    @JvmStatic external fun tell(phone: Long, json: ByteArray): Boolean
    @JvmStatic private external fun words(phone: Long, which: Int): ByteArray?
    @JvmStatic private external fun ask(phone: Long, which: Int): Boolean
    @JvmStatic external fun holds(phone: Long, x: Int, y: Int): Boolean
    @JvmStatic external fun coasts(phone: Long, x: Int, y: Int): Boolean
    @JvmStatic external fun turn(phone: Long): Int
    @JvmStatic external fun sheets(phone: Long): Int
    /** What TalkBack can read of the last frame; see [Reader]. */
    @JvmStatic external fun nodes(): ByteArray?

    // On any thread.
    @JvmStatic external fun icon(symbol: ByteArray): ByteArray?
    @JvmStatic external fun safe(server: ByteArray): Boolean
    @JvmStatic external fun alerts(was: ByteArray, channels: ByteArray): ByteArray?
    @JvmStatic external fun keys(): ByteArray?
    @JvmStatic external fun sign(secret: ByteArray, message: ByteArray): ByteArray?
    @JvmStatic external fun hash(data: ByteArray): ByteArray

    /** Both in the order that `bridge.c` has them. */
    enum class Words { ACTION, URL, FIELD, DRAFT, READS, THUMB, SNAPSHOT }
    enum class Asks { BUSY, DEEP, SLIDES, LOWERS, EDITS }
    fun words(phone: Long, which: Words) = words(phone, which.ordinal)
    fun ask(phone: Long, which: Asks) = ask(phone, which.ordinal)

    const val WANTS_FRAME = 1L
    const val SNAPSHOT = 4L
    const val DRAGGING = 16L
    const val DREW = 1L shl 32
}

/** The kinds of events; `ui_host_abi.h` and `phone.blood` say what is in each. */
internal object Ev {
    const val TICK = 1
    const val RESIZE = 2
    const val MOVE = 3
    const val DOWN = 4
    const val UP = 5
    const val SCROLL = 6
    const val KEY = 7
    const val BLUR = 12
    const val COMMIT = 16
    const val READER = 17
    const val SLIDE = 512
    const val TOP = 513
    const val LIFT = 514
    const val HOLD = 515
    const val ENTER = 13
    const val ESCAPE = 27
    /** Marks a scroll that goes on after the finger let go. */
    const val COASTING = 3 shl 19
}
