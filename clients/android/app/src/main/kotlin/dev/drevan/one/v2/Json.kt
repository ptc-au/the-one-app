package dev.drevan.one.v2

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener

/** The JSON in this text, or null when it is anything else. */
internal fun jsonOf(text: String?): Any? = try {
    if (text.isNullOrBlank()) null else JSONTokener(text).run { val value = nextValue(); if (nextClean() == '\u0000' && value !is String) value else null }
} catch (_: JSONException) { null }
internal fun jsonOf(bytes: ByteArray?) = jsonOf(bytes?.decodeToString())
internal fun objectOf(bytes: ByteArray?) = jsonOf(bytes) as? JSONObject
internal fun objectOf(text: String?) = jsonOf(text) as? JSONObject

internal fun textIn(json: Any?, key: String) = (json as? JSONObject)?.opt(key) as? String
internal fun JSONObject.real(key: String) = optDouble(key, 0.0).toFloat()
internal fun rowsIn(json: Any?, key: String): List<JSONObject> = ((json as? JSONObject)?.optJSONArray(key))?.objects() ?: emptyList()
internal fun JSONArray.objects() = (0 until length()).mapNotNull { opt(it) as? JSONObject }
internal fun json(vararg parts: Pair<String, Any?>) = JSONObject().apply { for ((key, value) in parts) put(key, value) }
internal fun listOfJson(rows: Iterable<Any>) = JSONArray().apply { rows.forEach { put(it) } }
