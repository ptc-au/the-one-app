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
        device: ByteArray?,
        demo: Boolean,
    )

    @JvmStatic
    external fun nativeStartWorker(view: BloodView)

    @JvmStatic
    external fun nativeStopWorker()

    fun configure(
        dataDir: String,
        serverUrl: String?,
        person: String?,
        device: String?,
        demo: Boolean,
    ) {
        nativeConfigure(
            dataDir.toByteArray(Charsets.UTF_8),
            serverUrl?.toByteArray(Charsets.UTF_8),
            person?.toByteArray(Charsets.UTF_8),
            device?.toByteArray(Charsets.UTF_8),
            demo,
        )
    }
}
