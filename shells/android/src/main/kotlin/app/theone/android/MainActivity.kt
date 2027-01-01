package app.theone.android

import android.app.Activity
import android.os.Bundle
import android.view.MotionEvent
import android.view.SurfaceHolder
import android.view.SurfaceView

class MainActivity : Activity(), SurfaceHolder.Callback {
    private var handle: Long = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val surfaceView = SurfaceView(this)
        surfaceView.holder.addCallback(this)
        setContentView(surfaceView)
        handle = nativeOpen("android".toByteArray())
    }

    override fun onDestroy() {
        if (handle != 0L) {
            nativeClose(handle)
            handle = 0L
        }
        super.onDestroy()
    }

    override fun surfaceCreated(holder: SurfaceHolder) {}

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        if (handle == 0L) return
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        val w = ((width / density) * 16f).toInt()
        val h = ((height / density) * 16f).toInt()
        nativeEvent(handle, 1, 0, w, h, System.nanoTime(), false, ByteArray(0))
    }

    override fun surfaceDestroyed(holder: SurfaceHolder) {}

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (handle == 0L) return super.onTouchEvent(event)
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        val x = ((event.x / density) * 16f).toInt()
        val y = ((event.y / density) * 16f).toInt()
        val kind = when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> 2
            MotionEvent.ACTION_UP -> 3
            MotionEvent.ACTION_MOVE -> 4
            else -> return super.onTouchEvent(event)
        }
        nativeEvent(handle, kind, 0, x, y, System.nanoTime(), false, ByteArray(0))
        return true
    }

    private external fun nativeOpen(saved: ByteArray): Long
    private external fun nativeClose(handle: Long): Boolean
    private external fun nativeEvent(
        handle: Long,
        kind: Int,
        mods: Int,
        a: Int,
        b: Int,
        nowNs: Long,
        reduceMotion: Boolean,
        text: ByteArray,
    ): Int

    companion object {
        init {
            System.loadLibrary("one_android")
        }
    }
}
