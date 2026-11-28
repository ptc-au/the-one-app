package app.theone.client

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.core.net.toUri
import org.json.JSONArray

/**
 * Every link of the network comes here (`tooling/android-apk` puts its filters on this activity), as Android can't say
 * which a filter leaves out: the app opens it, and the browser a link that finishes there (`browser-paths.json`, which
 * the edge says to iOS in its app site association too). It goes to the person's own browser by its package, as this
 * app's own sign-in page, opened for it, would otherwise come back here.
 */
class Links : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val link = intent.data
    if (link != null) {
      val keeps = JSONArray(assets.open("browser-paths.json").bufferedReader().use { it.readText() })
      val kept = (0 until keeps.length()).any { Regex(keeps.getString(it).split("*").joinToString(".*") { part -> Regex.escape(part) }).matches(link.path.orEmpty()) }
      startActivity(
        if (kept) Intent(Intent.ACTION_VIEW, link).setPackage(browser())
        else Intent(Intent.ACTION_VIEW, link, this, MainActivity::class.java),
      )
    }
    finish()
  }

  /** The package of the person's own browser: what takes an address with no host, which no app that claims a site's links does. */
  private fun browser(): String? {
    val dummy = Intent(Intent.ACTION_VIEW, "https://".toUri()).addCategory(Intent.CATEGORY_BROWSABLE)
    val chosen = packageManager.resolveActivity(dummy, PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName
    // With none chosen, Android's own chooser answers, which isn't one to open a link in.
    return if (chosen == "android") packageManager.queryIntentActivities(dummy, PackageManager.MATCH_ALL).firstOrNull()?.activityInfo?.packageName else chosen
  }
}
