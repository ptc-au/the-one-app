package dev.drevan.one.v2

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** The tokens and keys of this phone, sealed with a key that never leaves the phone's own Keystore. */
internal object Secrets {
    private const val KEY = "one"
    private lateinit var kept: android.content.SharedPreferences
    fun open(context: Context) { kept = context.getSharedPreferences("secrets", Context.MODE_PRIVATE) }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY, null) as? SecretKey)?.let { return it }
        val how = KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(how) }.generateKey()
    }

    /** Null when there is none, or when the Keystore can't open it any more. */
    fun get(name: String): ByteArray? {
        val sealed = Base64.decode(kept.getString(name, null) ?: return null, Base64.NO_WRAP)
        return try {
            Cipher.getInstance("AES/GCM/NoPadding").run { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed, 0, 12)); doFinal(sealed, 12, sealed.size - 12) }
        } catch (e: GeneralSecurityException) { Log.e("one", "Cannot open a secret", e); null }
    }

    /** Whether it was saved, or forgotten when [value] is null. */
    fun set(name: String, value: ByteArray?): Boolean {
        if (value == null) return kept.edit().remove(name).commit()
        return try {
            val sealed = Cipher.getInstance("AES/GCM/NoPadding").run { init(Cipher.ENCRYPT_MODE, key()); iv + doFinal(value) }
            kept.edit().putString(name, Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()
        } catch (e: GeneralSecurityException) { Log.e("one", "Cannot keep a secret", e); false }
    }

    fun token(server: String) = if (server.isEmpty()) null else get("token $server")?.decodeToString()
    fun setToken(server: String, token: String?) = set("token $server", token?.toByteArray())
}
