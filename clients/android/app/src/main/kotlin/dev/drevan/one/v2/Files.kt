package dev.drevan.one.v2

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageDecoder
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.activity.ComponentActivity
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** A file to upload, or what is [wrong] with it. */
internal class Picked(val name: String, val type: String, val data: ByteArray?, val wrong: String? = null)

/** For what takes longer than a frame. */
internal val aside = Executors.newSingleThreadExecutor()

/** The longest side of a photo that is sent, in pixels. Small print on a receipt can still be read then. */
private const val PHOTO_SIDE = 3000
/** The most bytes in a photo that is sent. Some apps take less than [FILE_MOST]: Claims stops at 10 MB. */
private const val PHOTO_MOST = 4 * 1024 * 1024
/** The most bytes in a file; see `MAX_BLOB` in Core. This way a video isn't read into memory first. */
private const val FILE_MOST = 15 * 1024 * 1024
private const val TOO_LARGE = "a file can be at most 15 MB"
private const val UNREADABLE = "this file can't be read"
private const val NO_PHOTO = "this photo can't be read"
private const val NO_SCAN = "this scan can't be read"
private const val JPEG = "image/jpeg"
private const val PDF = "application/pdf"

/** Where the files are that the camera makes and that other apps open. */
internal fun openedFolder(context: Context) = File(context.cacheDir, "opened")
internal fun shared(context: Context, file: File): Uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)

/** The first picture in [source], upright and as large as fits, on white where it is see-through: what is black on nothing, such as a scan or a logo, has to be read on a dark page. Null when it isn't one. */
private fun pictureOf(source: ImageDecoder.Source, wide: Float, high: Float): Bitmap? = try {
    val read = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
        val fit = min(1f, min(wide / info.size.width, high / info.size.height))
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        decoder.setTargetSize(max(1, (info.size.width * fit).roundToInt()), max(1, (info.size.height * fit).roundToInt()))
    }
    if (!read.hasAlpha()) read.copyTo8888() else Bitmap.createBitmap(read.width, read.height, Bitmap.Config.ARGB_8888).also { Canvas(it).run { drawColor(Color.WHITE); drawBitmap(read, 0f, 0f, null) } }
} catch (_: IOException) { null }
private fun Bitmap.copyTo8888() = if (config == Bitmap.Config.ARGB_8888) this else copy(Bitmap.Config.ARGB_8888, false)

/** The picture in [data] as large as fits, or null when it is something else, such as a PDF. */
internal fun pictureOf(data: ByteArray, wide: Float, high: Float) = pictureOf(ImageDecoder.createSource(ByteBuffer.wrap(data)), wide, high)

/** An upright JPEG of at most [PHOTO_SIDE] pixels and about [PHOTO_MOST] bytes. Where the photo was taken is left out. */
private fun jpegOf(context: Context, from: Uri): ByteArray? {
    val picture = pictureOf(ImageDecoder.createSource(context.contentResolver, from), PHOTO_SIDE.toFloat(), PHOTO_SIDE.toFloat()) ?: return null
    var out = ByteArray(0)
    for (quality in listOf(80, 60, 40, 20)) {
        out = ByteArrayOutputStream().also { picture.compress(Bitmap.CompressFormat.JPEG, quality, it) }.toByteArray()
        if (out.size <= PHOTO_MOST) break
    }
    return out
}

private fun mimeOf(extension: String) = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension.lowercase())
/** `IMG_1.HEIC` is `IMG_1.jpg` as a JPEG. A dot that starts no kind of picture is part of the name. */
private fun jpegName(name: String) = (if (mimeOf(name.substringAfterLast('.', ""))?.startsWith("image/") == true) name.substringBeforeLast('.') else name) + ".jpg"
/** What a photo or a scan is called that was taken now, such as `Receipt-20261224-093015.jpg`. */
private fun cameraName() = "Receipt-" + LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss"))

/** What an app takes, from its `accept`: MIME types and file endings. Anything, when it says nothing that Android knows. */
private class Accept(text: String) {
    val types = text.lowercase().split(",").map { it.trim() }.mapNotNull { if (it.startsWith(".")) mimeOf(it.drop(1)) else it.takeIf { "/" in it } }.ifEmpty { listOf("*/*") }
    fun takes(type: String) = types.any { it == "*/*" || it == type || it.endsWith("/*") && type.startsWith(it.dropLast(1)) }
    val photos get() = types.any { it == "*/*" || it.startsWith("image/") }
}

/** Has someone pick files or take them with the camera. Made with the activity, as Android hands what they pick only to that. */
internal class FilePicker(private val activity: ComponentActivity, private val choose: (List<Pair<String, () -> Unit>>) -> Unit) {
    private var accept = Accept("")
    private var multiple = false
    private var then: ((List<() -> Picked>) -> Unit)? = null
    private var photo: File? = null

    private val onePhoto = activity.registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { photos(listOfNotNull(it)) }
    private val morePhotos = activity.registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { photos(it) }
    private val oneFile = activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { files(listOfNotNull(it)) }
    private val moreFiles = activity.registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { files(it) }
    private val camera = activity.registerForActivityResult(ActivityResultContracts.TakePicture()) { took ->
        val file = photo ?: return@registerForActivityResult
        photo = null
        val name = cameraName() + ".jpg"
        if (took) give(listOf { jpeg(shared(activity, file), name, NO_PHOTO).also { file.delete() } }) else file.delete()
    }
    private val scanner = activity.registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) GmsDocumentScanningResult.fromActivityResultIntent(result.data)?.let(::scanned)
    }

    /** [scans] opens the scanner at once. [then] gets what makes each file, which takes a while. */
    fun open(accept: String, multiple: Boolean, scans: Boolean, then: (List<() -> Picked>) -> Unit) {
        this.accept = Accept(accept)
        this.multiple = multiple
        this.then = then
        val photos = this.accept.photos
        if (scans) { scan(); return }
        if (!photos && !this.accept.takes(PDF)) { attach(); return }
        val ways = ArrayList<Pair<String, () -> Unit>>()
        ways += "Scan Document" to ::scan
        if (photos) ways += "Choose Photos" to ::choosePhotos
        if (photos && activity.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) ways += "Take Photo" to ::takePhoto
        ways += "Attach Files" to ::attach
        choose(ways)
    }

    private fun give(files: List<() -> Picked>) { if (files.isNotEmpty()) then?.invoke(files); then = null }
    private fun giveWrong(name: String, why: String) = give(listOf { Picked(name, "", null, why) })
    private fun jpeg(from: Uri, name: String, wrong: String) = jpegOf(activity, from).let { Picked(name, JPEG, it, if (it == null) wrong else null) }

    private fun choosePhotos() { val images = PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly); if (multiple) morePhotos.launch(images) else onePhoto.launch(images) }
    private fun photos(all: List<Uri>) = give(all.map { uri -> { jpeg(uri, jpegName(about(uri).first ?: "Photo"), NO_PHOTO) } })

    private fun takePhoto() {
        val file = File(openedFolder(activity).apply { mkdirs() }, "camera.jpg")
        photo = file
        try { camera.launch(shared(activity, file)) } catch (_: ActivityNotFoundException) { giveWrong("Photo", "there is no camera app") }
    }

    private fun attach() { val types = accept.types.toTypedArray(); if (multiple) moreFiles.launch(types) else oneFile.launch(types) }
    private fun files(all: List<Uri>) = give(all.map { uri -> { read(uri) } })

    /** The name and the size of a file. */
    private fun about(uri: Uri): Pair<String?, Long> = activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use {
        if (it.moveToFirst()) it.getString(0) to (if (it.isNull(1)) 0L else it.getLong(1)) else null
    } ?: (null to 0L)

    private fun read(uri: Uri): Picked {
        val (given, size) = about(uri)
        val name = given ?: "File"
        val type = activity.contentResolver.getType(uri) ?: mimeOf(name.substringAfterLast('.', "")) ?: "application/octet-stream"
        // Hardly any app takes these. One that moves would stand still as a JPEG, and a drawing has no pixels.
        val own = type == "image/heic" || type == "image/heif"
        val turns = own || type.startsWith("image/") && type != "image/gif" && type != "image/svg+xml" && accept.takes(JPEG) && size > PHOTO_MOST
        val jpeg = if (turns) jpegOf(activity, uri) else null
        if (jpeg != null || own) return Picked(jpegName(name), JPEG, jpeg, if (jpeg == null) UNREADABLE else null)
        if (size > FILE_MOST) return Picked(name, type, null, TOO_LARGE)
        return whole(uri, name, type, UNREADABLE)
    }
    private fun whole(uri: Uri, name: String, type: String, wrong: String): Picked {
        // Not every app says how large its files are.
        val data = try { activity.contentResolver.openInputStream(uri)?.use { from ->
            val out = ByteArrayOutputStream()
            val part = ByteArray(1 shl 16)
            while (out.size() <= FILE_MOST) { val n = from.read(part); if (n < 0) break; out.write(part, 0, n) }
            out.toByteArray()
        } } catch (_: IOException) { null } catch (_: SecurityException) { null }
        return if (data != null && data.size > FILE_MOST) Picked(name, type, null, TOO_LARGE) else Picked(name, type, data, if (data == null) wrong else null)
    }

    private fun scan() {
        val (jpegs, pdf) = accept.takes(JPEG) to accept.takes(PDF)
        val how = GmsDocumentScannerOptions.Builder().setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL).setGalleryImportAllowed(true)
        if (pdf) how.setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_JPEG, GmsDocumentScannerOptions.RESULT_FORMAT_PDF) else how.setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_JPEG)
        if (!multiple && jpegs && !pdf) how.setPageLimit(1)
        GmsDocumentScanning.getClient(how.build()).getStartScanIntent(activity)
            .addOnSuccessListener { scanner.launch(IntentSenderRequest.Builder(it).build()) }
            .addOnFailureListener { giveWrong("Scan", it.localizedMessage ?: "the scanner didn't work") }
    }
    /** One page is a JPEG and more of them are one PDF, as far as the app takes those. */
    private fun scanned(scan: GmsDocumentScanningResult) {
        val pages = scan.pages ?: emptyList()
        val name = cameraName()
        val pdf = scan.pdf
        if (pdf != null && (pages.size > 1 || !accept.takes(JPEG))) give(listOf { whole(pdf.uri, "$name.pdf", PDF, NO_SCAN) })
        // The pages of one scan come at the same second.
        else give(pages.mapIndexed { i, page -> { jpeg(page.imageUri, name + (if (pages.size > 1) ".${i + 1}" else "") + ".jpg", NO_SCAN) } })
    }
}
