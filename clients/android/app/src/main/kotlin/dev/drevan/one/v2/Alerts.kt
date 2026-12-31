package dev.drevan.one.v2

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Says when a channel needs someone while the app isn't on screen. What is new, and the words for it, come from `alerts.blood`. Main thread only. */
internal object Alerts {
    private const val CHANNEL = "agents"
    private const val REFRESH = "refresh"
    private const val LINGER = "linger"
    private lateinit var app: Context
    private val kept get() = app.getSharedPreferences("alerts", Context.MODE_PRIVATE)
    private val manager get() = app.getSystemService(NotificationManager::class.java)
    /** "on", "off", or "denied" when only Android's own Settings can change it. */
    var state = "off"
        private set
    var changed: ((String) -> Unit)? = null
    private var onScreen = false
    /** Whether something is still on its way to the server. */
    var isSending: () -> Boolean = { false }

    fun open(context: Context) {
        app = context.applicationContext
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "Agents and requests", NotificationManager.IMPORTANCE_HIGH))
        look()
    }

    /** Finds out what Android allows. It never asks the person anything. */
    private fun look() {
        val now = if (!kept.getBoolean("on", false)) "off" else if (manager.areNotificationsEnabled()) "on" else if (kept.getBoolean("asked", false)) "denied" else "off"
        if (now == state) return
        state = now
        changed?.invoke(now)
    }

    /** [ask] has Android ask the person, which it does at most twice. */
    fun turn(on: Boolean, ask: (String) -> Unit, open: (Intent) -> Unit) {
        val refused = state == "denied"
        kept.edit().putBoolean("on", on).apply()
        if (!on) { WorkManager.getInstance(app).cancelUniqueWork(REFRESH); manager.cancelAll() }
        else if (refused) open(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, app.packageName))
        else if (Build.VERSION.SDK_INT >= 33 && !manager.areNotificationsEnabled()) { ask(Manifest.permission.POST_NOTIFICATIONS); return }
        look()
    }
    /** The person answered. */
    fun asked() { kept.edit().putBoolean("asked", true).apply(); look() }

    fun follow(server: String) {
        if (server == kept.getString("server", null)) return
        forget()
        kept.edit().putString("server", server).apply()
    }
    fun forget() { kept.edit().remove("server").remove("last").apply(); manager.cancelAll() }

    private fun last() = objectOf(kept.getString("last", null))

    /** Takes the list of channels as the server gave it. */
    fun heard(channels: ByteArray) {
        if (state != "on") { kept.edit().remove("last").apply(); return }
        val was = kept.getString("last", null) ?: ""
        val now = Native.alerts(was.toByteArray(), channels)?.decodeToString() ?: return
        if (now == was) return
        kept.edit().putString("last", now).apply()
        // Someone who looks at the app sees it there.
        if (onScreen) return
        for (each in rowsIn(last(), "news")) {
            val channel = textIn(each, "channel") ?: continue
            val open = PendingIntent.getActivity(app, channel.hashCode(), MainActivity.opening(app, channel), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            val said = textIn(each, "body") ?: ""
            // The newest word about a channel takes the place of the one before.
            manager.notify(channel, 0, Notification.Builder(app, CHANNEL).setSmallIcon(R.drawable.ic_one).setContentTitle(textIn(each, "title") ?: "").setContentText(said)
                .setStyle(Notification.BigTextStyle().bigText(said)).setContentIntent(open).setAutoCancel(true).setNumber(last()?.optInt("badge") ?: 0).build())
        }
    }

    // --- While the app isn't on screen ---

    fun came() {
        onScreen = true
        WorkManager.getInstance(app).cancelUniqueWork(LINGER)
        manager.cancelAll()
        // They may come from Android's Settings.
        look()
    }

    /** Android may stop an app that isn't on screen after a few seconds, unless it has work. */
    fun left() {
        onScreen = false
        val isOn = state == "on" && kept.getString("server", null) != null
        if (isOn || isSending()) WorkManager.getInstance(app).enqueueUniqueWork(LINGER, ExistingWorkPolicy.REPLACE, OneTimeWorkRequestBuilder<Linger>().build())
        if (!isOn) return
        val refresh = PeriodicWorkRequestBuilder<Refresh>(15, TimeUnit.MINUTES).setInitialDelay(15, TimeUnit.MINUTES).setConstraints(Constraints(requiredNetworkType = NetworkType.CONNECTED)).build()
        WorkManager.getInstance(app).enqueueUniquePeriodicWork(REFRESH, ExistingPeriodicWorkPolicy.KEEP, refresh)
    }

    private fun <T> onMain(ask: () -> T): T? {
        var got: T? = null
        val done = CountDownLatch(1)
        main.post { got = ask(); done.countDown() }
        return if (done.await(5, TimeUnit.SECONDS)) got else null
    }

    /** Looks once, on a thread of its own, and answers whether a channel still works. Null when nobody could tell. */
    private fun fetch(): Boolean? {
        val server = onMain { kept.getString("server", null).takeIf { state == "on" && !onScreen } } ?: return false
        val answer = Web.wait(Web.call((Web.to(server, "/api/channels", Secrets.token(server) ?: return false) ?: return false).build(), 15))
        if (answer.status != 200) return null
        return onMain {
            if (server == kept.getString("server", null)) heard(answer.body)
            last()?.optJSONObject("seen")?.let { seen -> seen.keys().asSequence().any { seen.optString(it) == "working" } } == true
        }
    }

    /** Android woke the app to look. */
    class Refresh(context: Context, how: WorkerParameters) : Worker(context, how) { override fun doWork(): Result { fetch(); return Result.success() } }

    /** Looks again until Android wants the app to stop, or until no channel works any more and all that was sent has got there. */
    class Linger(context: Context, how: WorkerParameters) : Worker(context, how) {
        override fun doWork(): Result {
            while (!isStopped) {
                val works = fetch() != false
                if (!works && onMain { isSending() } != true) break
                Thread.sleep(3000)
            }
            return Result.success()
        }
    }
}
