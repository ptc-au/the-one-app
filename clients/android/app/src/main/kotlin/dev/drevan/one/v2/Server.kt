package dev.drevan.one.v2

import android.os.Handler
import android.os.Looper
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Dispatcher
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.util.TimeZone
import java.util.concurrent.TimeUnit

internal val main = Handler(Looper.getMainLooper())

/** The same words as `UNSAFE` in `app.blood`. */
internal const val UNSAFE = "Use https:// for remote servers"
internal const val AWAY = "Couldn't reach the server"

/** `scheme://host:port` of what a person typed, or null. Without a scheme it gets https, and this phone itself http. */
internal fun serverFrom(typed: String): String? {
    var text = typed.trim()
    if (!text.contains("://")) text = (if (Regex("(localhost|127\\.0\\.0\\.1|\\[::1])(:[0-9]+)?/*", RegexOption.IGNORE_CASE).matches(text)) "http://" else "https://") + text
    val url = text.toHttpUrlOrNull() ?: return null
    if (url.username.isNotEmpty() || url.password.isNotEmpty()) return null
    val host = if (url.host.contains(":")) "[${url.host}]" else url.host
    val usual = if (url.isHttps) 443 else 80
    return "${url.scheme}://$host" + if (url.port == usual) "" else ":${url.port}"
}

/** What a server is called until someone names it: `host:port` of what [serverFrom] made. */
internal fun hostOf(server: String) = server.substringAfter("://")

/** Whether the token may go there; see `safe_for_secrets` in `app.blood`. */
internal fun isSafe(server: String) = Native.safe(server.toByteArray())

/** What came back. The [status] is 0 when no answer came. */
internal class Answer(val status: Int, val body: ByteArray, val response: Response?) {
    val took get() = status in 200..299
    val json by lazy { jsonOf(body) }
    fun header(name: String) = response?.header(name)
    /** What to say about an answer that isn't a yes. */
    val wrong get() = if (status == 401) "Sign in first" else textIn(json, "error") ?: AWAY
}

internal object Web {
    /** The server never redirects, and following one could take the token to another host. */
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false).dispatcher(Dispatcher().apply { maxRequestsPerHost = 32 }).build()
    private val within = HashMap<Long, OkHttpClient>()

    /** A request, or null for a server that would get the token in the clear. */
    fun to(server: String, path: String, token: String?): Request.Builder? {
        val url = (if (isSafe(server)) server + path else return null).toHttpUrlOrNull() ?: return null
        val request = Request.Builder().url(url)
        if (!token.isNullOrEmpty()) request.header("Authorization", "Bearer $token")
        // "Today" on a widget means today here.
        return request.header("X-UTC-Offset-Minutes", "${TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000}")
    }

    fun call(request: Request, seconds: Long): Call = synchronized(within) { within.getOrPut(seconds) { client.newBuilder().callTimeout(seconds, TimeUnit.SECONDS).readTimeout(seconds, TimeUnit.SECONDS).writeTimeout(seconds, TimeUnit.SECONDS).build() } }.newCall(request)

    /** Waits for the answer, for a thread that has nothing else to do. */
    fun wait(call: Call): Answer = try { call.execute().use { Answer(it.code, it.body.bytes(), it) } } catch (_: IOException) { Answer(0, ByteArray(0), null) }

    /** Has [then] hear the answer on the main thread. */
    fun send(call: Call, then: (Answer) -> Unit) = call.enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) { main.post { then(Answer(0, ByteArray(0), null)) } }
        override fun onResponse(call: Call, response: Response) {
            val answer = try { response.use { Answer(it.code, it.body.bytes(), it) } } catch (_: IOException) { Answer(0, ByteArray(0), null) }
            main.post { then(answer) }
        }
    })
}

internal fun Request.Builder.send(method: String, body: ByteArray?, type: String?) = method(method, if (body == null && method in listOf("GET", "HEAD", "DELETE")) null else (body ?: ByteArray(0)).toRequestBody(type?.toMediaTypeOrNull()))
