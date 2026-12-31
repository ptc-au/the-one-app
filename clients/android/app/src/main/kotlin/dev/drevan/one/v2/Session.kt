package dev.drevan.one.v2

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import okhttp3.Call
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.util.TimeZone

/** All between the screens and the server: what they read, what they send, who is signed in, and what this phone is there. `OneIOSController.m` does the same for the iPhone. Main thread only. */
internal class Session(private val context: Context, private val screen: Screen) {
    /** What this needs of the screens, which [Stage] has. */
    interface Screen {
        /** Hands over JSON. False when that can't be read. */
        fun tell(json: ByteArray): Boolean
        fun reads(): List<String>
        val busy: Boolean
        fun wake()
        /** Feels like a mistake. */
        fun buzz()
    }

    private val settings = context.getSharedPreferences("networks", Context.MODE_PRIVATE)
    var server = ""
        private set
    /** [server] is new here and hasn't sent a snapshot yet, so its address may be a typo. */
    private var untried = false
    /** The server is being asked about this phone, and it was asked since the app was last opened; see [enroll]. */
    private var enrolling = false
    private var enrolled = false
    /** Someone typed a token since. Only then does a phone that was revoked ask to be let in again. */
    private var newcomer = false
    /** Someone asked to be let in again, and hears it when that doesn't work. */
    private var requested = false
    /** What Blood wants to read now, what is on its way of that, what Blood last heard of each, what the server called that, and when it came. */
    private var wanted = emptyList<String>()
    private val reading = HashMap<String, Call>()
    private val told = HashMap<String, String>()
    private val etags = HashMap<String, String?>()
    private val heardAt = HashMap<String, Long>()
    /** What isn't on disk yet of what is kept there, by path without the query. */
    private val unsaved = HashMap<String, String>()
    /** Requests as `App.request` writes them, the one that [posting] sends, and those on their way that never wait for it. */
    private val outbox = ArrayDeque<JSONObject>()
    private var posting: Call? = null
    private var sending: JSONObject? = null
    private val apart = HashSet<Call>()
    private var introduced = false
    private var live = false
    private var atGoogle = false
    private var problem: String? = null
    /** Goes up when the server or the token changes. What was asked for before that is of no use then. */
    var visit = 0
        private set
    /** Whether the app is on screen, and how often it looks then. */
    private var running = false
    private var pace = QUIET
    /** Requests that should still get there when the app leaves the screen. */
    var underWay = 0
        private set

    // --- The screens ---

    fun news(vararg parts: Pair<String, Any?>) = news(json(*parts))
    fun news(host: JSONObject) = screen.tell(json("host" to host).toString().toByteArray())

    /** The first news. [heights] is what [Stage] knows of the screen. */
    fun introduce(kept: String, heights: JSONObject) {
        if (introduced) return
        introduced = true
        // Blood keeps the address, so there is one copy of it.
        server = textIn(objectOf(kept), "server") ?: ""
        addNetwork(server)
        val host = json("os" to "android", "server" to server, "signed_in" to hasToken, "notify" to Alerts.state, "version" to "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})", "networks" to networks())
        for (more in listOf(clock(), look(), heights, device())) for (key in more.keys()) host.put(key, more.get(key))
        if (server.isNotEmpty()) host.put("link", if (hasToken) "connecting" else "sign_in")
        news(host)
        val before = keptReads()
        for (path in before.keys()) news("cached" to json("path" to path, "json" to before.get(path)))
        Alerts.follow(server)
        read()
    }

    /** The time here, and how far that is ahead of UTC. */
    private fun clock() = System.currentTimeMillis().let { json("now" to it, "zone" to TimeZone.getDefault().getOffset(it) / 1000) }
    /** How the phone's owner wants text, for Blood to draw it so. */
    fun look() = json("text_scale" to context.textScale.toDouble(), "bold" to context.wantsBold, "sharp" to context.wantsContrast)

    fun start() {
        if (running) return
        running = true
        enrolled = false
        // Blood counts on from here, but its clock stands still while the phone sleeps.
        if (introduced) news(clock())
        if (atGoogle) { atGoogle = false; readAnew() } else read()
        repace()
    }

    fun stop() {
        running = false
        main.removeCallbacks(poll)
        dropQuickReads()
        keep()
    }

    private val poll = object : Runnable { override fun run() { read(); main.postDelayed(this, pace) } }
    private fun repace() {
        main.removeCallbacks(poll)
        pace = if (screen.busy) BUSY else QUIET
        if (running) main.postDelayed(poll, pace)
    }
    /** Asks more often while an agent works. */
    private fun keepPace() { if (running && pace != if (screen.busy) BUSY else QUIET) repace() }

    /** An agent often answers a moment after an action, so this looks again before the next poll is due. */
    private val quickRead = Runnable { read() }
    private fun readSoon() { dropQuickReads(); main.postDelayed(quickRead, 1000); main.postDelayed(quickRead, 2500) }
    private fun dropQuickReads() = main.removeCallbacks(quickRead)

    // --- What was on screen last time ---

    private val keptFile get() = File(context.noBackupFilesDir, "snapshot.json")
    private fun keptReads(): JSONObject = try { objectOf(keptFile.readText())?.takeIf { textIn(it, "server") == server }?.optJSONObject("reads") } catch (_: java.io.IOException) { null } ?: JSONObject()

    /** Keeps Home and the list of channels for the next cold start, without what the server was asked to keep secret or what is in any Thing. No messages are kept. */
    private fun keep() {
        if (unsaved.isEmpty()) return
        val reads = keptReads()
        for ((path, text) in unsaved) reads.put(path, jsonOf(text))
        unsaved.clear()
        for (row in rowsIn(reads.opt(SNAPSHOT), "threads")) row.remove("secret")
        for (row in rowsIn(reads.opt(SNAPSHOT), "things")) row.remove("toml")
        write(keptFile, json("server" to server, "reads" to reads).toString().toByteArray())
    }

    private fun forgetKept() {
        forgetReads()
        unsaved.clear()
        keptFile.delete()
        openedFolder(context).deleteRecursively()
    }

    // --- Reading ---

    val hasToken get() = !Secrets.token(server).isNullOrEmpty()
    private fun request(path: String) = Web.to(server, path, Secrets.token(server))

    /** Another page or channel needs something else, and its first read can't wait for a poll. */
    fun readIfOther() { if (introduced && running && wanted != screen.reads()) read() }

    /** Asks for everything that isn't on its way yet. Each comes in by itself, so a slow one holds nothing up. */
    fun read() {
        if (!introduced || !running) return
        wanted = screen.reads()
        for (path in reading.keys - wanted.toSet()) reading.remove(path)?.cancel()
        // A page that opens again later hears it in full.
        for (each in listOf(told, etags, heardAt)) each.keys.retainAll(wanted.toSet())
        if (server.isNotEmpty() && !isSafe(server)) { offline(UNSAFE); return }
        for (path in wanted) if (path !in reading && !holds(path)) get(path)
    }

    /** Whether what [path] gave last is still new enough: for each read of pull requests the server asks the Git host, which only takes so many. */
    private fun holds(path: String) = path.endsWith("/prs") && heardAt[path]?.let { SystemClock.elapsedRealtime() - it < PULLS } == true

    private fun get(path: String) {
        val request = request(path) ?: return
        etags[path]?.let { request.header("If-None-Match", it) }
        val call = Web.call(request.build(), 15)
        reading[path] = call
        Web.send(call) { answer ->
            // An answer from the server before this one, or from before a change, is of no use.
            if (reading[path] === call) { reading.remove(path); got(path, answer) }
        }
    }

    private fun got(path: String, answer: Answer) {
        heardAt[path] = SystemClock.elapsedRealtime()
        val status = answer.status
        var wrong = if (status == 200 || status == 304) null else textIn(answer.json, "error") ?: ""
        val text = answer.body.decodeToString()
        if (wrong != null) Log.w("one", "Cannot read $path: $status $wrong")
        if (status == 200 && text != told[path]) {
            // Only whole JSON goes inside other JSON.
            if (answer.json != null && screen.tell("{\"host\":{\"read\":{\"path\":${JSONObject.quote(path)},\"json\":$text}}}".toByteArray())) {
                told[path] = text
                etags[path] = answer.header("ETag")
                val bare = path.substringBefore("?")
                if (bare in listOf(SNAPSHOT, HOME, CHANNELS)) unsaved[bare] = text
                if (bare == CHANNELS) Alerts.heard(answer.body)
            } else wrong = "Couldn't read the server's answer"
        // Seconds on screen still count up.
        } else if (wrong == null && screen.busy) screen.wake()

        if (!path.startsWith(SNAPSHOT)) { if (wrong != null) missed(path, wrong); return }
        if (status == 401 || status == 403) {
            news("link" to "sign_in")
            live = false
            problem = null
        // The page says that it is offline, and why is for the server's own log.
        } else if (wrong != null) offline(if (status == 200) wrong else "")
        else {
            if (!live) news("link" to "live")
            live = true
            untried = false
            problem = null
            enroll()
        }
        keepPace()
    }

    /** Says once why something couldn't be read, until it can be. */
    private fun missed(path: String, why: String) {
        if (told[path] == why) return
        told[path] = why
        etags.remove(path)
        news("read" to json("path" to path, "error" to why))
    }

    /** The next reads come in full, and what is on its way doesn't count: it may be from before a change. */
    private fun forgetReads() {
        val old = reading.values.toList()
        reading.clear(); told.clear(); etags.clear(); heardAt.clear()
        for (call in old) call.cancel()
    }
    fun readAnew() { forgetReads(); read() }
    /** The next list of channels counts as new, so what it says about notifications is right at once. */
    fun forgetTold() { told.clear(); etags.clear() }

    /** Says each problem once, not on every poll. */
    private fun offline(why: String) {
        if (why.isNotEmpty() && why != problem) news("link" to "offline", "notice" to why) else news("link" to "offline")
        problem = why
        live = false
    }

    // --- Sending ---

    /** Takes a request that Blood made. */
    fun take(asked: JSONObject) {
        // Such as a stop, which is of no use behind something slow.
        if (asked.optBoolean("apart")) send(asked)?.let { apart += it.first; it.second() } else outbox += asked
    }

    /** One at a time, so messages arrive in the order they were sent. */
    fun post() {
        while (posting == null && outbox.isNotEmpty()) {
            val asked = outbox.removeFirst()
            val (call, go) = send(asked) ?: continue
            posting = call
            sending = asked
            go()
        }
        keepPace()
    }

    /** The request that Blood asked for and what starts it, or null when it can't go to this server, which Blood hears at once. */
    private fun send(asked: JSONObject): Pair<Call, () -> Unit>? {
        val request = request(textIn(asked, "path") ?: "")
        if (request == null) { answer(asked, null, if (server.isEmpty()) "Sign in first" else UNSAFE, false); return null }
        val body = asked.opt("body")?.toString()?.toByteArray()
        request.send(textIn(asked, "method") ?: "POST", body, "application/json".takeIf { body != null })
        val call = Web.call(sign(request.build()), 60)
        return call to { hold(call) { answered(call, asked, it) } }
    }
    private fun sign(request: Request) = keys?.sign(request) ?: request

    /** Someone who taps Allow and locks the phone still allowed it, so the app stays until this is answered; see [Alerts.left]. */
    private fun hold(call: Call, then: (Answer) -> Unit) {
        underWay++
        Web.send(call) { then(it); underWay-- }
    }

    private fun answered(call: Call, asked: JSONObject, answer: Answer) {
        if (call === posting) { posting = null; sending = null } else if (!apart.remove(call)) return
        // Whatever an app does by itself changes nothing of what is read here. Anything else may have, also when it failed: Blood can show a change that the server didn't make.
        val changes = !isCall(asked)
        if (changes) forgetReads()
        answer(asked, answer.json, if (answer.took) null else answer.wrong, answer.status == 0)
        if (answer.status == 401) news("link" to "sign_in")
        // That may be about this phone, if someone revoked it meanwhile.
        if (answer.status == 401 || answer.status == 403) enrolled = false
        if (changes) { if (answer.took && running) readSoon(); read() }
        post()
    }

    /** Whether this only asks an app of a Plugin something. */
    private fun isCall(asked: JSONObject) = textIn(asked, "path")?.endsWith("/call") == true

    /** Tells Blood what came of a request, by its `key`. [wrong] is null when it went well, and [unknown] says the server may have it all the same. Nothing that was sent goes along: it can have a secret in it, which Blood still has. */
    private fun answer(asked: JSONObject, got: Any?, wrong: String?, unknown: Boolean) {
        val key = textIn(asked, "key") ?: ""
        if (wrong == null && news("answer" to json("key" to key, "ok" to true, "json" to (got ?: JSONObject())))) return
        if (!isCall(asked)) screen.buzz()
        val said = json("key" to key, "ok" to false, "error" to (wrong ?: "Couldn't read the server's answer"), "unknown" to unknown)
        // What is wrong by its code, what would help, and the Home that is there now when an edit was of an older one.
        if (wrong != null && got is JSONObject) for (more in listOf("code", "fix", "home")) if (got.has(more)) said.put(more, got.get(more))
        news("answer" to said)
    }

    /** Asks the server for [path], or posts [body] there when there is one. */
    private fun ask(path: String, body: JSONObject?, then: (Answer) -> Unit) {
        val request = request(path) ?: return then(Answer(0, json("error" to UNSAFE).toString().toByteArray(), null))
        if (body != null) request.send("POST", body.toString().toByteArray(), "application/json")
        hold(Web.call(if (body == null) request.build() else sign(request.build()), 60), then)
    }

    // --- Files ---

    /** Gets a file from the server. */
    fun fetch(path: String, then: (Answer) -> Unit) {
        val request = if (path.startsWith("/api/")) request(path) else null
        val before = visit
        if (request == null) then(Answer(0, ByteArray(0), null)) else Web.send(Web.call(sign(request.build()), 60)) { then(if (visit == before) it else Answer(0, ByteArray(0), null)) }
    }

    /** Uploads one file to [path]. [then] hears what the server made of it, or why that didn't work. */
    fun upload(path: String, file: Picked, then: (JSONObject?, String?) -> Unit) {
        val request = if (file.data == null) null else request(path)
        if (request == null) { then(null, file.wrong ?: AWAY); return }
        request.send("POST", file.data, file.type).header("X-File-Name", Uri.encode(file.name, ""))
        hold(Web.call(sign(request.build()), 120)) { answer ->
            val made = (answer.json as? JSONObject)?.takeIf { answer.took && textIn(it, "id") != null }
            then(made, if (made == null) answer.wrong else null)
        }
    }

    // --- Signing in ---

    /** Google refuses to sign anyone in inside a web view, so this goes to the browser. What came of it is in what [start] asks for. */
    fun signInAtGoogle(open: (Uri) -> Boolean) {
        val before = server
        ask("/api/oauth/google/start", null) { answer ->
            if (server != before) return@ask
            val url = Uri.parse(textIn(answer.json, "url") ?: "")
            if (!answer.took || url.scheme?.lowercase() != "https") { leftForGoogle(if (answer.took) "Couldn't open Google" else answer.wrong); return@ask }
            atGoogle = open(url)
            leftForGoogle(if (atGoogle) null else "Couldn't open the browser")
        }
    }
    /** Tells Blood that Google's page is open, or why it isn't. */
    private fun leftForGoogle(wrong: String?) {
        if (wrong != null) screen.buzz()
        news("google" to true, "notice" to wrong)
    }

    /** Tries what was typed. Blood hears why it can't be used, or how the connection is once the server has answered. */
    fun signIn(typed: JSONObject) = refuse(useServer(textIn(typed, "server") ?: "", textIn(typed, "token") ?: ""))
    private fun refuse(wrong: String?) {
        if (wrong == null) return
        screen.buzz()
        news("refused" to wrong)
    }

    /** Asks what an invite is for. Whoever has its link needs no token for that. */
    fun seeInvite(link: JSONObject) {
        val code = textIn(link, "code") ?: return
        val request = Web.to(serverFrom(textIn(link, "server") ?: "") ?: return, "/api/auth/invite?code=${Uri.encode(code)}", null) ?: return
        Web.send(Web.call(request.build(), 60)) { answer ->
            val got = json("code" to code, "gone" to (answer.status == 403 || answer.status == 404))
            if (answer.status == 200) for (key in listOf("workspace", "role")) got.put(key, textIn(answer.json, key))
            news("invite" to got)
        }
    }

    /** Takes an invite for someone new, and signs in with the token that comes back. */
    fun join(typed: JSONObject) {
        val to = serverFrom(textIn(typed, "server") ?: "") ?: return refuse(NO_ADDRESS)
        val request = Web.to(to, "/api/auth/invite", null) ?: return refuse(UNSAFE)
        val body = JSONObject()
        for (key in listOf("code", "name", "email")) body.put(key, textIn(typed, key) ?: "")
        request.send("POST", body.toString().toByteArray(), "application/json")
        hold(Web.call(request.build(), 60)) { answer ->
            val token = if (answer.status == 200) textIn(answer.json, "token") else null
            refuse(when {
                !token.isNullOrEmpty() -> useServer(to, token)
                answer.status == 403 || answer.status == 404 -> "This invite was used already, or it has ended. Ask for a new one."
                answer.status == 409 -> "This email already has an account. Sign in with its token instead."
                else -> textIn(answer.json, "error") ?: AWAY
            })
        }
    }

    /** Null, or why it can't be used. */
    private fun useServer(typed: String, typedToken: String): String? {
        val to = serverFrom(typed) ?: return NO_ADDRESS
        if (!isSafe(to)) return UNSAFE
        val token = typedToken.trim()
        if (token.isNotEmpty() && !Secrets.setToken(to, token)) return "This phone didn't save the token"
        val moves = to != server
        if (token.isNotEmpty() || moves) forgetKept()
        val cut = if (moves) null else sending
        // What was sent already has the address and token of its own server, so it may still get there. Nobody waits for the answer.
        if (moves) { posting = null; apart.clear() }
        dropRequests()
        if (moves) {
            dropActions()
            // Someone who types another address after one that never worked corrects it.
            if (untried) { Secrets.setToken(server, null); DeviceKeys.forget(server); saveNetwork(server, null) }
            untried = addNetwork(to)
        }
        server = to
        forgetDevice()
        newcomer = token.isNotEmpty()
        Alerts.follow(to)
        val host = json("server" to to, "link" to if (hasToken) "connecting" else "sign_in", "signed_in" to hasToken, "networks" to networks())
        device().let { for (key in it.keys()) host.put(key, it.get(key)) }
        news(host)
        // It was on its way to this same server, so the next read says whether it got there.
        if (cut != null) answer(cut, null, AWAY, true)
        read()
        post()
        return null
    }

    // --- This phone as a device ---

    private var ownKeys: DeviceKeys? = null
    /** The keys of this phone on the server, or null while nobody is signed in. */
    private val keys: DeviceKeys? get() { if (ownKeys == null && hasToken) ownKeys = DeviceKeys.of(server); return ownKeys }
    private fun forgetDevice() { ownKeys = null; enrolling = false; enrolled = false; requested = false }

    /** Which device this phone is, for Blood. The id is "" until the server knows it, and the status until the server said it. */
    private fun device() = keys.let { json("device_id" to (it?.deviceId ?: ""), "fingerprint" to (it?.fingerprint ?: ""), "device_status" to (it?.status ?: "")) }

    /** Finds this phone among the devices on the server, or adds it. The network's owner approves it like any other device, and it signs nothing before that. So while it waits, this looks again with each poll. */
    private fun enroll() {
        val own = keys
        if (enrolling || own == null || enrolled && own.status != "pending") return
        enrolling = true
        ask("/api/devices", null) { answer ->
            if (ownKeys !== own) return@ask
            enrolling = false
            // The next poll tries again.
            if ((answer.json as? JSONObject)?.optJSONArray("devices") == null) { Log.w("one", "Cannot look for this phone: ${answer.status} ${answer.wrong}"); return@ask }
            enrolled = true
            val row = rowsIn(answer.json, "devices").find { textIn(it, "pub_sign_key") == own.publicSign }
            if (row != null) {
                val now = textIn(row, "status") ?: ""
                if (now != "revoked") { newcomer = false; became(textIn(row, "id") ?: "", now); return@ask }
                became("", now)
                if (!newcomer) return@ask
                // The server never takes a revoked key again.
                renewKeys()
            }
            enrollAs(Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME) ?: Build.MODEL, true)
        }
    }

    /** Adds this phone as a device that only signs and opens: without `capabilities`, nothing ever runs on it. [again] is whether to try under another name when the server has that one. */
    private fun enrollAs(name: String, again: Boolean) {
        val own = keys ?: return
        val body = json("name" to name, "os" to "android", "arch" to "aarch64", "capabilities" to listOfJson(emptyList()), "role" to "admin", "sign_key" to own.publicSign, "box_key" to own.publicBox)
        ask("/api/devices/enroll", body) { answer ->
            if (ownKeys !== own) return@ask
            val made = if (answer.took) textIn(answer.json, "id") else null
            if (!made.isNullOrEmpty()) { newcomer = false; requested = false; became(made, textIn(answer.json, "status") ?: "pending"); readAnew(); return@ask }
            Log.w("one", "Cannot enroll this phone: ${answer.status} ${answer.wrong}")
            if (answer.status == 409 && again) {
                // Two phones of one model have the same name. Or these keys are of someone who used this phone before, whose device it stays.
                renewKeys()
                enrollAs("$name ${keys?.fingerprint?.take(4)?.uppercase() ?: ""}", false)
            } else if (requested) {
                // Someone waits for this, and can ask again.
                requested = false
                became("", "revoked")
                news("notice" to answer.wrong)
            }
        }
    }

    /** This phone was revoked and asks to be let in again. The server never takes a revoked key again, so it does that with new ones. What an older look for this phone finds is of the old keys and counts for nothing. */
    fun requestAccess() {
        renewKeys()
        enrolling = false
        enrolled = false
        requested = true
        news(device())
        enroll()
    }
    private fun renewKeys() { DeviceKeys.forget(server); ownKeys = null }

    private fun became(id: String, status: String) {
        val own = keys ?: return
        if (id == own.deviceId && status == own.status) return
        own.deviceId = id
        own.status = status
        news(device())
    }

    // --- Networks ---

    /** The servers someone signed in to, in that order, each with its address and name. Their tokens are in [Secrets]. */
    private fun saved() = ((jsonOf(settings.getString("all", null)) as? org.json.JSONArray)?.objects() ?: emptyList()).mapNotNull { row -> textIn(row, "server")?.let { it to (textIn(row, "name") ?: hostOf(it)) } }
    /** The same for Blood, which also hears which one is `active`. */
    private fun networks() = listOfJson(saved().map { (address, name) -> json("server" to address, "name" to name, "active" to (address == server)) })

    /** Gives a network a name, or forgets it without one. A new one goes last. */
    private fun saveNetwork(address: String, name: String?) {
        val all = saved().toMutableList()
        val at = all.indexOfFirst { it.first == address }
        if (at >= 0) all.removeAt(at)
        if (name != null) all.add(if (at >= 0) at else all.size, address to name)
        settings.edit().putString("all", listOfJson(all.map { json("server" to it.first, "name" to it.second) }).toString()).apply()
    }
    /** Saves a server that isn't there yet under its address. False when there is nothing to save. */
    private fun addNetwork(address: String): Boolean {
        if (address.isEmpty() || saved().any { it.first == address }) return false
        saveNetwork(address, hostOf(address))
        return true
    }

    /** `{"op":"switch","server":".."}`, `{"op":"remove","server":".."}` or `{"op":"rename","server":"..","name":".."}`. */
    fun network(asked: JSONObject) {
        val address = serverFrom(textIn(asked, "server") ?: "") ?: return
        when (textIn(asked, "op")) {
            "switch" -> if (address != server) {
                // Nobody corrects an address here, so the network they leave stays.
                untried = false
                useServer(address, "")?.let { news("notice" to it) }
            }
            "remove" -> removeNetwork(address)
            "rename" -> if (saved().any { it.first == address }) {
                saveNetwork(address, textIn(asked, "name")?.trim()?.ifEmpty { null } ?: hostOf(address))
                news("networks" to networks())
            }
        }
    }

    /** Forgets a network, its token and what this phone was there. After the one in use comes the first that is left, or none. */
    private fun removeNetwork(address: String) {
        if (!Secrets.setToken(address, null)) { news("notice" to STUCK); return }
        DeviceKeys.forget(address)
        saveNetwork(address, null)
        if (address != server) { news("networks" to networks()); return }
        for ((next, _) in saved()) if (useServer(next, "") == null) return
        leave()
        server = ""
        untried = false
        news("server" to "", "signed_out" to true, "networks" to networks())
    }

    // --- Leaving a server ---

    /** Whatever is under way belongs to the server and token of before. */
    private fun dropRequests() {
        visit++
        dropQuickReads()
        forgetReads()
        val old = posting
        posting = null
        sending = null
        old?.cancel()
        live = false
        problem = null
    }
    /** The server they were for is not this one any more. */
    private fun dropActions() {
        outbox.clear()
        val old = apart.toList()
        apart.clear()
        for (call in old) call.cancel()
    }
    private fun leave() {
        forgetDevice()
        dropRequests()
        dropActions()
        forgetKept()
        Alerts.forget()
    }

    fun reconnect() {
        live = false
        // The same problem is worth saying again to someone who asked.
        problem = null
        readAnew()
        post()
    }

    fun signOut() {
        if (!Secrets.setToken(server, null)) { news("notice" to STUCK); return }
        // Whoever signs in next may be someone else, so this phone is a new device then.
        DeviceKeys.forget(server)
        leave()
        news("signed_out" to true)
    }

    private companion object {
        /** While an agent works, its words should seem to be typed. Otherwise there is little to hear. */
        const val BUSY = 600L
        const val QUIET = 2500L
        const val PULLS = 60_000L
        /** What `App.reads` asks for that is kept for the next cold start. The first also says whether the server takes the token. */
        const val SNAPSHOT = "/api/shell/snapshot"
        const val HOME = "/api/home"
        const val CHANNELS = "/api/channels"
        const val NO_ADDRESS = "That isn't a server address"
        const val STUCK = "This phone didn't let go of the token"
    }
}

/** Writes a file as a whole or not at all. */
internal fun write(file: File, bytes: ByteArray) {
    val new = File(file.path + ".new")
    try { new.writeBytes(bytes); if (!new.renameTo(file)) Log.e("one", "Cannot replace $file") } catch (e: java.io.IOException) { Log.e("one", "Cannot write $file", e) }
}
