package dev.drevan.one.v2

import android.util.Base64
import okhttp3.Request
import okio.Buffer

/** What makes this phone a device of a server; `clients/ios/Sources/DeviceKeys.h` says what is signed, and how. Both keys to sign with come first, public and secret, then both to seal with, and then the device's id as text. */
internal class DeviceKeys private constructor(private val server: String, kept: ByteArray) {
    private val keys = kept.copyOf(LENGTH)
    var deviceId = kept.copyOfRange(LENGTH, kept.size).decodeToString()
        set(value) {
            if (value == field) return
            field = value
            Secrets.set("keys $server", keys + value.toByteArray())
        }
    /** "" until the server says it. */
    var status = ""
    val publicSign = hex(keys.copyOf(SIGN_PUBLIC))
    val publicBox = hex(keys.copyOfRange(SIGN_PUBLIC + SIGN_SECRET, SIGN_PUBLIC + SIGN_SECRET + BOX_PUBLIC))
    val fingerprint = hex(Native.hash((publicSign + publicBox).toByteArray())).chunked(4).take(8).joinToString(" ")

    /** Signs a request as this device, once the network's owner has approved it. */
    fun sign(request: Request): Request {
        if (deviceId.isEmpty() || status != "active") return request
        val body = Buffer().also { request.body?.writeTo(it) }.readByteArray()
        val path = request.url.encodedPath + (request.url.encodedQuery?.let { "?$it" } ?: "")
        val now = "${System.currentTimeMillis()}"
        val said = listOf("one-request:v1", deviceId, now, request.method, path, hex(Native.hash(body))).joinToString("\n")
        val signature = Native.sign(keys.copyOfRange(SIGN_PUBLIC, SIGN_PUBLIC + SIGN_SECRET), said.toByteArray()) ?: return request
        return request.newBuilder().header("X-One-Device-Id", deviceId).header("X-One-Timestamp", now).header("X-One-Signature", Base64.encodeToString(signature, Base64.NO_WRAP)).build()
    }

    companion object {
        private const val SIGN_PUBLIC = 1984
        private const val SIGN_SECRET = 96
        private const val BOX_PUBLIC = 1216
        private const val LENGTH = SIGN_PUBLIC + SIGN_SECRET + BOX_PUBLIC + 32
        private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

        /** The keys for [server], new ones when there are none yet. */
        fun of(server: String): DeviceKeys? {
            if (server.isEmpty()) return null
            Secrets.get("keys $server")?.takeIf { it.size >= LENGTH }?.let { return DeviceKeys(server, it) }
            val made = Native.keys() ?: return null
            return if (Secrets.set("keys $server", made)) DeviceKeys(server, made) else null
        }
        fun forget(server: String) { Secrets.set("keys $server", null) }
    }
}
