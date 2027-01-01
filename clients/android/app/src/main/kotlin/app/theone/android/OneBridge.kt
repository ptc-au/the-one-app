package app.theone.android

import org.bloodlang.ui.BloodView

/** JNI bridge to `app/android/native/bridge.c` and `app/android/main.blood`. */
internal object OneBridge {
    init {
        System.loadLibrary("one_android")
    }

    @JvmStatic
    external fun nativeConfigure(
        dataDir: ByteArray,
        serverUrl: ByteArray?,
        person: ByteArray?,
        personExplicit: Boolean,
        device: ByteArray?,
        demo: Boolean,
        isPhone: Boolean,
    ): Long

    @JvmStatic
    external fun nativeStartWorker(ownerId: Long, view: BloodView)

    @JvmStatic
    external fun nativeStopWorker(ownerId: Long)

    fun configure(
        dataDir: String,
        serverUrl: String?,
        person: String,
        personExplicit: Boolean,
        device: String,
        demo: Boolean,
        isPhone: Boolean,
    ): Long = nativeConfigure(
        dataDir.toByteArray(Charsets.UTF_8),
        serverUrl?.toByteArray(Charsets.UTF_8),
        person.toByteArray(Charsets.UTF_8),
        personExplicit,
        device.toByteArray(Charsets.UTF_8),
        demo,
        isPhone,
    )
}
