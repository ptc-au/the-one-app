package dev.drevan.one.v2

import android.graphics.Rect
import android.os.Bundle
import android.view.View
import android.view.accessibility.AccessibilityEvent
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat.AccessibilityActionCompat
import androidx.customview.widget.ExploreByTouchHelper
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Tells TalkBack what Blood drew on [page]. [press] hears the id of what someone activates. */
internal class Reader(private val page: View, private val press: (Long) -> Unit) : ExploreByTouchHelper(page) {
    private class Node(val id: Long, val x: Float, val y: Float, val w: Float, val h: Float, val label: String, val value: String, val role: Int, val flags: Int)
    private var bytes: ByteArray? = null
    private var nodes = emptyMap<Int, Node>()
    /** Blood's ids are 64 bits wide and Android's are 31, so each gets a number here the first time it is seen. */
    private val numbers = HashMap<Long, Int>()

    /** Another frame was drawn. */
    fun drew() {
        val now = Native.nodes()
        if (now.contentEquals(bytes)) return
        bytes = now
        nodes = if (now == null) emptyMap() else read(now)
        numbers.values.retainAll(nodes.keys)
        invalidateRoot()
    }

    /** The bytes as `bridge.c` puts them together: how many, `A11yNode`s of 64 bytes, and their words. */
    private fun read(all: ByteArray): Map<Int, Node> {
        val b = ByteBuffer.wrap(all).order(ByteOrder.nativeOrder())
        val count = b.getLong(0).toInt()
        val words = 8 + count * SIZE
        val out = LinkedHashMap<Int, Node>()
        for (i in 0 until count) {
            val at = 8 + i * SIZE
            fun text(of: Int) = String(all, words + b.getInt(at + of), b.getInt(at + of + 4), Charsets.UTF_8)
            val node = Node(b.getLong(at), b.getFloat(at + 16), b.getFloat(at + 20), b.getFloat(at + 24), b.getFloat(at + 28), text(32), text(40), all[at + 56].toInt(), all[at + 57].toInt())
            // What only holds others says nothing by itself.
            if (node.w <= 0 || node.h <= 0 || node.role < HEADING || node.label.isEmpty() && node.value.isEmpty()) continue
            out[numbers.getOrPut(node.id) { ++last }] = node
        }
        return out
    }
    private var last = 0

    override fun getVirtualViewAt(x: Float, y: Float): Int {
        val d = page.resources.displayMetrics.density
        return nodes.entries.lastOrNull { (_, n) -> x / d >= n.x && x / d < n.x + n.w && y / d >= n.y && y / d < n.y + n.h }?.key ?: HOST_ID
    }
    override fun getVisibleVirtualViews(ids: MutableList<Int>) { ids.addAll(nodes.keys) }

    override fun onPopulateNodeForVirtualView(id: Int, info: AccessibilityNodeInfoCompat) {
        val node = nodes[id]
        val d = page.resources.displayMetrics.density
        info.contentDescription = node?.label?.ifEmpty { node.value } ?: ""
        info.setBoundsInParent(if (node == null) Rect(0, 0, 1, 1) else Rect((node.x * d).toInt(), (node.y * d).toInt(), ((node.x + node.w) * d).toInt(), ((node.y + node.h) * d).toInt()))
        if (node == null) return
        if (node.value.isNotEmpty() && node.label.isNotEmpty()) info.stateDescription = node.value
        info.className = when (node.role) { BUTTON -> "android.widget.Button"; FIELD -> "android.widget.EditText"; SWITCH -> "android.widget.Switch"; RADIO -> "android.widget.RadioButton"; IMAGE -> "android.widget.ImageView"; else -> "android.widget.TextView" }
        info.isHeading = node.role == HEADING
        if (node.role == SWITCH || node.role == RADIO) { info.isCheckable = true; info.setChecked(if (node.flags and 1 != 0) AccessibilityNodeInfoCompat.CHECKED_STATE_TRUE else AccessibilityNodeInfoCompat.CHECKED_STATE_FALSE) }
        info.isSelected = node.flags and 4 != 0
        info.isEnabled = node.flags and 8 == 0
        if (info.isEnabled && node.role in listOf(BUTTON, FIELD, SWITCH, RADIO)) { info.isClickable = true; info.addAction(AccessibilityActionCompat.ACTION_CLICK) }
    }

    override fun onPerformActionForVirtualView(id: Int, action: Int, arguments: Bundle?): Boolean {
        val node = nodes[id] ?: return false
        if (action != AccessibilityNodeInfoCompat.ACTION_CLICK) return false
        press(node.id)
        sendEventForVirtualView(id, AccessibilityEvent.TYPE_VIEW_CLICKED)
        return true
    }

    private companion object {
        const val SIZE = 64
        const val HEADING = 5
        const val BUTTON = 7
        const val FIELD = 8
        const val SWITCH = 9
        const val RADIO = 12
        const val IMAGE = 13
    }
}
