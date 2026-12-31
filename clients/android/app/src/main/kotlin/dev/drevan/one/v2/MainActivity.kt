package dev.drevan.one.v2

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.webkit.URLUtil
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import org.json.JSONObject
import java.io.File
import java.io.IOException

class MainActivity : ComponentActivity() {
    private var phone = 0L
    private lateinit var stage: Stage
    private lateinit var session: Session
    private lateinit var menus: Menus
    private lateinit var picker: FilePicker
    private val stateFile get() = File(noBackupFilesDir, "shell.json")
    private val allow = registerForActivityResult(ActivityResultContracts.RequestPermission()) { Alerts.asked() }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        if (android.os.Build.VERSION.SDK_INT >= 29) window.isNavigationBarContrastEnforced = false
        Secrets.open(this)
        Alerts.open(this)
        val kept = try { stateFile.readBytes() } catch (_: IOException) { null }
        phone = Native.open(this, kept, true, false)
        check(phone != 0L) { "Blood didn't start" }
        stage = Stage(this, phone) { saved -> aside.execute { write(stateFile, saved) } }
        session = Session(this, stage)
        menus = Menus(this, stage) { session }
        picker = FilePicker(this, menus::ways)
        stage.session = session
        stage.kept = kept?.decodeToString() ?: ""
        stage.asked = ::asked
        setContentView(stage)
        onBackPressedDispatcher.addCallback(this, stage.back)
        Alerts.changed = { now -> session.forgetTold(); session.news("notify" to now) }
        Alerts.isSending = { session.underWay > 0 }
        opened(intent)
    }

    override fun onStart() { super.onStart(); Alerts.came(); stage.start(); session.start() }
    override fun onStop() {
        stage.leave()
        session.stop()
        stage.stop()
        Alerts.left()
        super.onStop()
    }
    override fun onDestroy() {
        menus.close()
        Alerts.changed = null
        super.onDestroy()
        Native.close(phone)
    }
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); opened(intent) }

    /** A notification about a channel was tapped. */
    private fun opened(intent: Intent) {
        val channel = intent.getStringExtra(CHANNEL) ?: return
        intent.removeExtra(CHANNEL)
        menus.close()
        stage.onceThere { session.news("open" to channel); session.read() }
    }

    /** Does what Blood asks for by [url]; the `_URL`s in `app.blood` say what each has in it. */
    private fun asked(url: String) {
        if (isDestroyed) return
        val what = url.removePrefix("one-ios:").substringBefore(":")
        val rest = url.removePrefix("one-ios:").substringAfter(":", "")
        if (!url.startsWith("one-ios:")) { webAddress(url)?.let { leaveFor(this, it) }; return }
        val json by lazy { objectOf(rest) ?: JSONObject() }
        when (what) {
            "reconnect" -> session.reconnect()
            "sign-out" -> session.signOut()
            "sign-in" -> session.signIn(json)
            "invite" -> session.seeInvite(json)
            "join" -> session.join(json)
            "network" -> session.network(json)
            "google" -> session.signInAtGoogle { leaveFor(this, it) }
            "renew" -> session.requestAccess()
            "reread" -> session.readAnew()
            "notify" -> Alerts.turn(rest == "on", allow::launch, ::startActivity)
            "select" -> WordsSheet(this, json).let { menus.show(it.sheet, it.content) }
            "confirm" -> menus.confirm(json)
            "menu" -> menus.choose(json)
            "share" -> menus.share(rest)
            "pick" -> pick(json)
            "picture" -> loadPicture(json)
            "unload" -> rest.toIntOrNull()?.let { Native.unload(phone, it) }
            "file" -> openFile(json)
            "halt" -> stage.stopCoasting()
            "wake" -> stage.postDelayed({ stage.wake() }, rest.toDoubleOrNull()?.toLong() ?: 0)
            "page" -> openApp(json)
            "bump" -> stage.bump()
            "copy" -> { copy(this, rest); stage.bump() }
        }
    }

    /** The web address that [text] is, also when it is only a path on the server. Without one Blood hears about it. */
    private fun webAddress(text: String): Uri? {
        val url = Uri.parse(if (text.startsWith("/")) session.server + text else text)
        if (isWeb(url)) return url
        session.news("notice" to "That isn't a web address")
        return null
    }

    /** Opens the website of an app: its `url`, its `name` and the `group` it is from. The same Group name on another network is another Group. */
    private fun openApp(page: JSONObject) {
        val url = webAddress(textIn(page, "url") ?: "") ?: return
        startActivity(WebPage.opening(this, url, textIn(page, "name") ?: "", "${session.server} ${textIn(page, "group") ?: ""}"))
    }

    // --- Files ---

    /** Has someone pick files for an app, and uploads them one after the other. */
    private fun pick(asked: JSONObject) {
        val visit = session.visit
        picker.open(textIn(asked, "accept") ?: "", asked.optBoolean("multiple"), asked.optBoolean("scans")) { files ->
            if (session.visit != visit) return@open
            upload(asked, "count" to files.size)
            upload(asked, files, visit)
        }
    }
    /** Tells Blood how a file is doing that was picked. */
    private fun upload(asked: JSONObject, vararg news: Pair<String, Any?>) = session.news("upload" to json("screen" to asked.opt("screen"), "id" to asked.opt("id"), *news))

    /** Blood hears of every one of them, so none seems to go on forever. */
    private fun upload(asked: JSONObject, files: List<() -> Picked>, visit: Int) {
        if (files.isEmpty()) return
        aside.execute {
            val file = files.first()()
            main.post {
                fun next(blob: JSONObject?, wrong: String?) {
                    if (blob != null) upload(asked, "name" to file.name, "blob" to blob) else upload(asked, "name" to file.name, "error" to (wrong ?: AWAY))
                    upload(asked, files.drop(1), visit)
                }
                if (session.visit != visit) next(null, null) else session.upload(textIn(asked, "path") ?: "", file, ::next)
            }
        }
    }

    /** Loads a picture onto the graphics card for Blood to draw, as sharp as the screen is. */
    private fun loadPicture(asked: JSONObject) {
        val n = asked.opt("n") as? Number ?: return
        session.fetch(textIn(asked, "url") ?: "") { answer ->
            if (!answer.took) { session.news("picture" to json("n" to n)); return@fetch }
            val name = nameOf(answer, "")
            aside.execute {
                val picture = pictureOf(answer.body, dp(asked.real("w")), dp(asked.real("h")))
                main.post {
                    if (isDestroyed) return@post
                    if (picture == null) { session.news("picture" to json("n" to n, "document" to true, "name" to name)); return@post }
                    val image = stage.upload(picture)
                    if (!session.news("picture" to json("n" to n, "image" to image, "w" to picture.width, "h" to picture.height, "name" to name))) Native.unload(phone, image)
                }
            }
        }
    }

    /** What to call a file from the server: as it says itself, or else [usual]. Never a path. */
    private fun nameOf(answer: Answer, usual: String): String {
        val given = answer.header("Content-Disposition")
        val guess = URLUtil.guessFileName(answer.response?.request?.url.toString(), given, answer.header("Content-Type")?.substringBefore(";"))
        val plain = usual.replace("/", "-")
        if (given != null || plain.isEmpty()) return guess
        return if ("." in plain || "." !in guess) plain else plain + "." + guess.substringAfterLast(".")
    }

    /** Gets a file from the server and shows it in an app for it. */
    private fun openFile(asked: JSONObject) {
        val path = textIn(asked, "url") ?: return
        val visit = session.visit
        session.fetch(path) { answer ->
            // Whoever is signed in now didn't ask for it.
            if (session.visit != visit) { session.news("opened" to path); return@fetch }
            if (!answer.took) { session.news("opened" to path, "notice" to answer.wrong); return@fetch }
            val name = nameOf(answer, textIn(asked, "name") ?: "")
            aside.execute {
                val folder = openedFolder(this)
                folder.deleteRecursively()
                val file = File(folder, File(name).name.ifEmpty { "File" })
                val kept = try { folder.mkdirs(); file.writeBytes(answer.body); true } catch (_: IOException) { false }
                main.post {
                    if (!kept) { session.news("opened" to path, "notice" to "This phone couldn't save the file"); return@post }
                    session.news("opened" to path)
                    if (!isDestroyed && lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED)) show(file)
                }
            }
        }
    }
    private fun show(file: File) {
        val at = shared(this, file)
        val type = contentResolver.getType(at)
        try { startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(at, type).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)) }
        // Nothing here can show it, but some other app may take it.
        catch (_: ActivityNotFoundException) { startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, at).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), null)) }
    }

    companion object {
        private const val CHANNEL = "channel"
        fun opening(context: Context, channel: String): Intent = Intent(context, MainActivity::class.java).putExtra(CHANNEL, channel).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
}
