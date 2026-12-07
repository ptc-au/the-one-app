package app.theone.client

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.annotation.Keep
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

/**
 * What a notification reaches this phone through: a data message from FCM holding the notification encrypted to this
 * phone (`n`), which Google carries without reading. It's opened here, with the key in the app's own folder, by the
 * app's Rust (`open`, `client::notification`), and shown as the system's own notification. It runs whether or not
 * the app does, and a message that only wakes the app starts its client without its window (`wake`).
 */
@Keep
class Notifications : FirebaseMessagingService() {
  override fun onCreate() {
    Crashes.install(this)
    super.onCreate()
  }

  override fun onNewToken(token: String) {
    token(token)
  }

  override fun onMessageReceived(message: RemoteMessage) {
    // A server asks the app something while it isn't running, as Computer Use does of this phone's screen: its
    // client starts without its window, which Android allows for a high-priority message, and answers.
    if (message.data["wake"] != null) return wake(this, dataDir.absolutePath)
    val sealed = message.data["n"] ?: return
    val said = open(dataDir.absolutePath, sealed)?.let(::JSONObject) ?: return
    val manager = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(NotificationChannel(CHANNEL, "Notifications", NotificationManager.IMPORTANCE_HIGH))
    }
    // A tap opens the app, on the app the notification is from.
    val tap = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra("app", said.optString("app"))
    val shown = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle(said.optString("title"))
      .setContentText(said.optString("text").ifEmpty { null })
      .setAutoCancel(true)
      .setContentIntent(PendingIntent.getActivity(this, message.sentTime.toInt(), tap, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
      .build()
    manager.notify(message.sentTime.toInt(), shown)
  }

  companion object {
    private const val CHANNEL = "notifications"
    private const val PREFS = "one_notifications"
    private const val ASKED = "asked"

    init {
      System.loadLibrary("app")
    }

    /** 0 = prompt (not asked yet), 1 = denied, 2 = granted. */
    @JvmStatic
    fun permissionState(context: Context): Int {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        return if (NotificationManagerCompat.from(context).areNotificationsEnabled()) 2 else 1
      }
      if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
        return 2
      }
      val asked = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(ASKED, false)
      return if (asked) 1 else 0
    }

    @JvmStatic
    fun requestPermission(id: Long) {
      MainActivity.requestNotificationPermission(id)
    }

    fun markAsked(context: Context) {
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(ASKED, true).apply()
    }

    @JvmStatic
    fun getToken(id: Long) {
      try {
        FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
          if (task.isSuccessful) {
            tokenResult(id, task.result, null)
          } else {
            tokenResult(id, null, task.exception?.message ?: "Firebase gave no push token")
          }
        }
      } catch (e: Exception) {
        tokenResult(id, null, e.message ?: e.toString())
      }
    }

    /** The notification `sealed` (base64) opened with the key in `home`, as JSON: its title, text and app. Null if it doesn't open. */
    @JvmStatic external fun open(home: String, sealed: String): String?

    /** Starts the app's client kept in `home` without its window, and returns once it's told its servers it's watching. */
    @JvmStatic external fun wake(context: Context, home: String)

    /** Tells the app's client that Android ended its last run for `reason`, as `ApplicationExitInfo` says (`exited`). */
    @JvmStatic external fun exited(reason: String)

    @JvmStatic external fun permissionResult(id: Long, granted: Boolean)
    @JvmStatic external fun tokenResult(id: Long, token: String?, error: String?)
    @JvmStatic external fun token(token: String)
    @JvmStatic external fun tapped(app: String)
  }
}
