package app.theone.renderer;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Outline;
import android.graphics.Rect;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import androidx.activity.BackEventCompat;
import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.Keep;
import java.util.ArrayList;

/**
 * Where an activity's native windows are (`renderer::platform::android`): each a view over its content, the newest in
 * front, which Back closes. Its activity attaches it as it's made, which makes the UI thread the native windows'
 * thread, and says when the system turns light or dark, animations go on or off, or the font size changes. Rust calls the rest, on the UI thread.
 * Kept whole (`@Keep`) as a release build shrinks it: Rust calls it by name.
 */
@Keep
public final class NativeHost {
    private static ComponentActivity activity;
    private static Runnable changed;
    private static final ArrayList<NativeView> open = new ArrayList<>();
    /** The view under every other, as a phone's launcher's is: Back doesn't close it. */
    private static NativeView root;
    private static OnBackPressedCallback back;
    /** Asks for `RECORD_AUDIO` as Android's permission flow does, and hears its answer (`nativeMicrophone`). */
    private static androidx.activity.result.ActivityResultLauncher<String> microphone;
    /** Shows Google's document scanner (ML Kit's), and hears what it scanned (`nativeScanned`). */
    private static androidx.activity.result.ActivityResultLauncher<androidx.activity.result.IntentSenderRequest> scanner;
    /** Without it (no Google Play services), images chosen from the device's own picker, which come back as `nativeScanned` does. */
    private static androidx.activity.result.ActivityResultLauncher<String> photos;
    /** The system's Photo Picker, for one image or several, and the document picker likewise, which each come back as `nativeChosen` does. */
    private static androidx.activity.result.ActivityResultLauncher<androidx.activity.result.PickVisualMediaRequest> photo;
    private static androidx.activity.result.ActivityResultLauncher<androidx.activity.result.PickVisualMediaRequest> photoMany;
    private static androidx.activity.result.ActivityResultLauncher<String[]> document;
    private static androidx.activity.result.ActivityResultLauncher<String[]> documentMany;
    /** What dims what's under an app's view as the rail's line pulls it home (`moved`), under every app's view. */
    private static View dim;

    private NativeHost() {}

    /** `activity` hosts native windows from now; `changed` is told as the first opens and the last closes. */
    public static void attach(ComponentActivity activity, Runnable changed) {
        NativeHost.activity = activity;
        NativeHost.changed = changed;
        microphone = activity.registerForActivityResult(
                new androidx.activity.result.contract.ActivityResultContracts.RequestPermission(), NativeHost::nativeMicrophone);
        scanner = activity.registerForActivityResult(
                new androidx.activity.result.contract.ActivityResultContracts.StartIntentSenderForResult(), NativeHost::scanned);
        photos = activity.registerForActivityResult(
                new androidx.activity.result.contract.ActivityResultContracts.GetMultipleContents(), NativeHost::chosen);
        photo = activity.registerForActivityResult(
                new androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia(), uri -> copy(uri == null ? java.util.Collections.<android.net.Uri>emptyList() : java.util.Collections.singletonList(uri)));
        photoMany = activity.registerForActivityResult(
                new androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia(), NativeHost::copy);
        document = activity.registerForActivityResult(
                new androidx.activity.result.contract.ActivityResultContracts.OpenDocument(), uri -> copy(uri == null ? java.util.Collections.<android.net.Uri>emptyList() : java.util.Collections.singletonList(uri)));
        documentMany = activity.registerForActivityResult(
                new androidx.activity.result.contract.ActivityResultContracts.OpenMultipleDocuments(), NativeHost::copy);
        nativeAttach(dark(activity), reduced(), activity.getResources().getConfiguration().fontScale);
    }

    public static void configurationChanged(Context context) {
        nativeAppearance(dark(context), reduced(), context.getResources().getConfiguration().fontScale);
    }

    /** Whether a native window is open, which Back closes: an app's, over the launcher's. */
    public static boolean isOpen() {
        return !open.isEmpty();
    }

    /** Remove animations, in Accessibility: animators run at no length, as Chrome reads `prefers-reduced-motion`. */
    private static boolean reduced() {
        return !android.animation.ValueAnimator.areAnimatorsEnabled();
    }

    private static boolean dark(Context context) {
        return (context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    /**
     * A window's view, over the page, or with `root` under every other window's. Every SurfaceView's surface is
     * under the activity's window, in no order among those of a layer, so an app's is a media overlay's, the layer
     * above, over the root's.
     */
    static NativeView open(long id, String title, boolean root) {
        NativeView view = new NativeView(activity, id);
        view.setContentDescription(title);
        // Hidden until its page has what it first asked for (`show`): a hidden SurfaceView has no surface yet.
        view.setVisibility(android.view.View.INVISIBLE);
        ViewGroup content = activity.findViewById(android.R.id.content);
        ViewGroup.LayoutParams fill = new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        if (root) {
            NativeHost.root = view;
            content.addView(view, open.isEmpty() ? content.getChildCount() : content.indexOfChild(open.get(0)), fill);
            listen();
            return view;
        }
        view.setZOrderMediaOverlay(true);
        // The rail's line, in the middle of its right edge, is pulled in, which the system's back gesture from that edge
        // would take: that stretch of the edge is the view's (DESIGN.md, The rail), a fingertip wide and taller than it.
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            view.addOnLayoutChangeListener((changed, left, top, right, bottom, wasLeft, wasTop, wasRight, wasBottom) -> {
                float density = changed.getResources().getDisplayMetrics().density;
                int middle = (bottom - top) / 2;
                Rect line = new Rect(right - left - Math.round(24 * density), middle - Math.round(56 * density), right - left, middle + Math.round(56 * density));
                changed.setSystemGestureExclusionRects(java.util.Collections.singletonList(line));
            });
        }
        content.addView(view, fill);
        open.add(view);
        listen();
        changed();
        return view;
    }

    /**
     * Back goes to the newest window, else the root, from the first that opens: added after the activity's own, it's
     * asked first. What it doesn't take (the root with nothing open over its page) goes on to the activity's.
     *
     * An app's window that Back closes follows the back gesture as it's made, as Material's predictive back has a
     * screen do: smaller, toward the edge it's swiped from, its corners rounding, what's under it showing round it;
     * let go, it goes, and taken back, it springs back.
     */
    private static void listen() {
        if (back != null) return;
        back = new OnBackPressedCallback(true) {
            private NativeView going;

            @Override public void handleOnBackStarted(BackEventCompat event) {
                NativeView to = open.isEmpty() ? null : open.get(open.size() - 1);
                going = to != null && to.closes() ? to : null;
            }

            @Override public void handleOnBackProgressed(BackEventCompat event) {
                if (going == null) return;
                // Material's: 90% at the most, moved toward the edge by a twentieth of the width less 8 dp.
                float progress = event.getProgress();
                float width = going.getWidth() / going.getResources().getDisplayMetrics().density;
                float toward = event.getSwipeEdge() == BackEventCompat.EDGE_LEFT ? 1 : -1;
                moved(going, 1 - 0.1f * progress, toward * (width / 20 - 8) * progress, 0, 1, 32 * progress, 0);
            }

            @Override public void handleOnBackCancelled() {
                if (going == null) return;
                NativeView stays = going;
                going = null;
                stays.animate().scaleX(1).scaleY(1).translationX(0).setDuration(200).withEndAction(() -> moved(stays, 1, 0, 0, 1, 0, 0)).start();
            }

            @Override public void handleOnBackPressed() {
                NativeView to = open.isEmpty() ? root : open.get(open.size() - 1);
                if (to != null && to == going) {
                    // It goes as it is, fading, then closes.
                    going = null;
                    to.animate().alpha(0).scaleX(to.getScaleX() * 0.95f).scaleY(to.getScaleY() * 0.95f).setDuration(150).withEndAction(() -> {
                        if (!to.back()) moved(to, 1, 0, 0, 1, 0, 0);
                    }).start();
                    return;
                }
                going = null;
                if (to != null && to.back()) return;
                setEnabled(false);
                activity.getOnBackPressedDispatcher().onBackPressed();
                setEnabled(true);
            }
        };
        activity.getOnBackPressedDispatcher().addCallback(activity, back);
    }

    /** Shows it, once Rust has let go of the windows: its surface comes as it's shown, which Rust draws on. */
    static void show(NativeView view) {
        view.post(() -> view.setVisibility(android.view.View.VISIBLE));
    }

    /**
     * Draws `view` as the rail's pull has it: grown by `scale` about its middle, moved by `x`, `y` points, as opaque as
     * `opacity`, its corners `corner` points round, and what's under it dimmed by `dim` (the black over it, 0 to 1). An
     * app's view is a media overlay, over the activity's window, so the dim, a view in it, is under every app's.
     */
    static void moved(NativeView view, float scale, float x, float y, float opacity, float corner, float dim) {
        float density = view.getResources().getDisplayMetrics().density;
        view.setScaleX(scale);
        view.setScaleY(scale);
        view.setTranslationX(x * density);
        view.setTranslationY(y * density);
        view.setAlpha(opacity);
        view.setOutlineProvider(new ViewOutlineProvider() {
            @Override public void getOutline(View of, Outline outline) {
                outline.setRoundRect(0, 0, of.getWidth(), of.getHeight(), corner * density);
            }
        });
        view.setClipToOutline(corner > 0);
        if (NativeHost.dim == null) {
            NativeHost.dim = new View(activity);
            NativeHost.dim.setBackgroundColor(Color.BLACK);
            ViewGroup content = activity.findViewById(android.R.id.content);
            content.addView(NativeHost.dim, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        NativeHost.dim.setAlpha(dim);
        NativeHost.dim.setVisibility(dim > 0 ? View.VISIBLE : View.GONE);
    }

    /** Hides it, as the root is while the page shows an app over it; `show` shows it again. */
    static void hide(NativeView view) {
        view.post(() -> view.setVisibility(android.view.View.INVISIBLE));
    }

    static void close(NativeView view) {
        ViewGroup parent = (ViewGroup) view.getParent();
        if (parent != null) parent.removeView(view);
        if (view == root) root = null;
        open.remove(view);
        changed();
    }

    static void activate(NativeView view) {
        // The root stays under every other.
        if (view == root) return;
        view.bringToFront();
        open.remove(view);
        open.add(view);
    }

    /** What's on Android's clipboard, as text, for a keyboard's Ctrl+V. */
    static String paste() {
        android.content.ClipboardManager clipboard = activity.getSystemService(android.content.ClipboardManager.class);
        android.content.ClipData clip = clipboard == null ? null : clipboard.getPrimaryClip();
        if (clip == null || clip.getItemCount() == 0) return null;
        CharSequence text = clip.getItemAt(0).coerceToText(activity);
        return text == null ? null : text.toString();
    }

    /** Puts `text` on Android's clipboard, for a keyboard's Ctrl+C. */
    static void copy(String text) {
        android.content.ClipboardManager clipboard = activity.getSystemService(android.content.ClipboardManager.class);
        if (clipboard != null) clipboard.setPrimaryClip(android.content.ClipData.newPlainText(null, text));
    }

    /** Android's share sheet for `text`, as a page's `navigator.share` opens it. */
    static void share(String text) {
        android.content.Intent send = new android.content.Intent(android.content.Intent.ACTION_SEND).setType("text/plain").putExtra(android.content.Intent.EXTRA_TEXT, text);
        activity.startActivity(android.content.Intent.createChooser(send, null));
    }

    /**
     * A haptic, by iOS's name (`haptic` in the UI library), played on `view` as Android's own, which follows the
     * system's Touch feedback: Flutter's choices for iOS's impacts and selection.
     */
    public static void haptic(View view, String kind) {
        boolean modern = android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R;
        int played;
        switch (kind) {
            case "light": case "soft": played = HapticFeedbackConstants.VIRTUAL_KEY; break;
            case "medium": played = HapticFeedbackConstants.KEYBOARD_TAP; break;
            case "heavy": case "rigid": played = HapticFeedbackConstants.CONTEXT_CLICK; break;
            case "selection": played = HapticFeedbackConstants.CLOCK_TICK; break;
            case "success": played = modern ? HapticFeedbackConstants.CONFIRM : HapticFeedbackConstants.VIRTUAL_KEY; break;
            case "warning": played = HapticFeedbackConstants.LONG_PRESS; break;
            case "error": played = modern ? HapticFeedbackConstants.REJECT : HapticFeedbackConstants.LONG_PRESS; break;
            default: return;
        }
        view.performHapticFeedback(played);
    }

    /**
     * Google's document scanner, as Android's own apps show it (Drive's Scan): it finds each page's edges, takes it by
     * itself, flattens it and scans as many in a row as its person likes. Full mode, JPEG pages, no limit on pages. With
     * no Google Play services to show it, the device's picker of images. Rust hears what was scanned (`nativeScanned`).
     */
    static void scan() {
        com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions options = new com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions.Builder()
                .setGalleryImportAllowed(false)
                .setScannerMode(com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions.SCANNER_MODE_FULL)
                .setResultFormats(com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions.RESULT_FORMAT_JPEG)
                .build();
        com.google.mlkit.vision.documentscanner.GmsDocumentScanning.getClient(options).getStartScanIntent(activity)
                .addOnSuccessListener(sender -> scanner.launch(new androidx.activity.result.IntentSenderRequest.Builder(sender).build()))
                .addOnFailureListener(failure -> photos.launch("image/*"));
    }

    /**
     * Google's code scanner (ML Kit's, Play services' own screen, which needs no camera permission of the app's): the camera
     * reading a QR code, shown over the app. Rust hears the code, none if it was cancelled, or why not (`nativeCodeRead`).
     */
    static void scanCode() {
        com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions options = new com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions.Builder()
                .setBarcodeFormats(com.google.mlkit.vision.barcode.common.Barcode.FORMAT_QR_CODE)
                .build();
        com.google.mlkit.vision.codescanner.GmsBarcodeScanning.getClient(activity, options).startScan()
                .addOnSuccessListener(barcode -> nativeCodeRead(barcode.getRawValue(), 0))
                .addOnCanceledListener(() -> nativeCodeRead(null, 0))
                .addOnFailureListener(failure -> {
                    android.util.Log.w("NativeHost", "the code scanner didn't open: " + failure);
                    nativeCodeRead(null, 2);
                });
    }

    private static android.hardware.SensorEventListener tilting;

    /**
     * Starts or stops telling Rust how the phone is held (`nativeTilted`), as the web's `deviceorientation` event has it, in
     * degrees: `beta` the top tipped back from flat (90 upright), `gamma` the right side down, `alpha` which way it faces from
     * where it was. The game rotation vector, which has no compass in it, so it needs none calibrated and doesn't jump.
     * → whether the phone has one.
     */
    static boolean orientation(boolean on) {
        if (activity == null) return false;
        android.hardware.SensorManager sensors = (android.hardware.SensorManager) activity.getSystemService(Context.SENSOR_SERVICE);
        android.hardware.Sensor rotation = sensors.getDefaultSensor(android.hardware.Sensor.TYPE_GAME_ROTATION_VECTOR);
        if (rotation == null) return false;
        if (tilting != null) sensors.unregisterListener(tilting);
        tilting = null;
        if (!on) return true;
        tilting = new android.hardware.SensorEventListener() {
            private final float[] matrix = new float[9];
            private final float[] angles = new float[3];

            @Override
            public void onSensorChanged(android.hardware.SensorEvent event) {
                android.hardware.SensorManager.getRotationMatrixFromVector(matrix, event.values);
                android.hardware.SensorManager.getOrientation(matrix, angles);
                // Android's azimuth turns clockwise and its pitch is negative upright; the web's alpha turns counterclockwise.
                nativeTilted((360 - Math.toDegrees(angles[0]) % 360) % 360, -Math.toDegrees(angles[1]), Math.toDegrees(angles[2]));
            }

            @Override
            public void onAccuracyChanged(android.hardware.Sensor sensor, int accuracy) {}
        };
        sensors.registerListener(tilting, rotation, 1_000_000 / 60);
        return true;
    }

    private static final java.util.concurrent.ExecutorService reader = java.util.concurrent.Executors.newSingleThreadExecutor();
    private static com.google.mlkit.vision.text.TextRecognizer recognizer;

    /**
     * Where each word of the picture `image` (a file's bytes) is, by Google's text recognizer (ML Kit's, Play services' own
     * model, so the app stays small): a JSON array of `{rawValue, boundingBox: {x, y, width, height}}` an element a word, in
     * the picture's own pixels as it's shown, its EXIF orientation applied. Rust hears it, or why not, as `key` was
     * given (`nativeTextDetected`).
     */
    static void detectText(byte[] image, long key) {
        reader.execute(() -> {
            try {
                android.graphics.Bitmap bitmap = upright(image);
                if (bitmap == null) {
                    nativeTextDetected(key, "That isn't a picture the device reads", null);
                    return;
                }
                if (recognizer == null) recognizer = com.google.mlkit.vision.text.TextRecognition.getClient(com.google.mlkit.vision.text.latin.TextRecognizerOptions.DEFAULT_OPTIONS);
                recognizer.process(com.google.mlkit.vision.common.InputImage.fromBitmap(bitmap, 0))
                        .addOnSuccessListener(reader, text -> {
                            try {
                                org.json.JSONArray words = new org.json.JSONArray();
                                for (com.google.mlkit.vision.text.Text.TextBlock block : text.getTextBlocks()) {
                                    for (com.google.mlkit.vision.text.Text.Line line : block.getLines()) {
                                        for (com.google.mlkit.vision.text.Text.Element element : line.getElements()) {
                                            android.graphics.Rect box = element.getBoundingBox();
                                            if (box == null) continue;
                                            words.put(new org.json.JSONObject().put("rawValue", element.getText()).put("boundingBox",
                                                    new org.json.JSONObject().put("x", box.left).put("y", box.top).put("width", box.width()).put("height", box.height())));
                                        }
                                    }
                                }
                                nativeTextDetected(key, null, words.toString());
                            } catch (org.json.JSONException e) {
                                nativeTextDetected(key, e.toString(), null);
                            }
                        })
                        .addOnFailureListener(reader, failure -> nativeTextDetected(key, String.valueOf(failure.getMessage()), null));
            } catch (RuntimeException | java.io.IOException e) {
                nativeTextDetected(key, e.toString(), null);
            }
        });
    }

    /** What's told a passkey's answer: the credential as WebAuthn's JSON, or why there's none, and neither where its person cancelled. */
    public interface Passkey {
        void answered(String error, String credential);
    }

    /** `passkey`, for an app's native window, told by the `key` it was given (`nativePasskey`). */
    static void passkey(String request, boolean create, long key) {
        passkey(request, create, (error, credential) -> nativePasskey(key, error, credential));
    }

    /**
     * Asks Credential Manager to use a passkey, or with `create` to make one, for `request` (WebAuthn's options as JSON),
     * and tells `answer`: for an app's native window (`Device::passkey`), and for the network's sign-in page in the
     * web view (`MainActivity`).
     */
    public static void passkey(String request, boolean create, Passkey answer) {
        activity.runOnUiThread(() -> {
            androidx.credentials.CredentialManager manager = androidx.credentials.CredentialManager.create(activity);
            java.util.concurrent.Executor main = androidx.core.content.ContextCompat.getMainExecutor(activity);
            if (create) {
                manager.createCredentialAsync(activity, new androidx.credentials.CreatePublicKeyCredentialRequest(request), null, main,
                        new androidx.credentials.CredentialManagerCallback<androidx.credentials.CreateCredentialResponse, androidx.credentials.exceptions.CreateCredentialException>() {
                            @Override
                            public void onResult(androidx.credentials.CreateCredentialResponse made) {
                                answer.answered(null, ((androidx.credentials.CreatePublicKeyCredentialResponse) made).getRegistrationResponseJson());
                            }

                            @Override
                            public void onError(androidx.credentials.exceptions.CreateCredentialException e) {
                                if (e instanceof androidx.credentials.exceptions.CreateCredentialCancellationException) answer.answered(null, null);
                                else answer.answered(passkeyError(e.getType(), e.getMessage()), null);
                            }
                        });
                return;
            }
            androidx.credentials.GetCredentialRequest ask = new androidx.credentials.GetCredentialRequest(
                    java.util.Collections.singletonList(new androidx.credentials.GetPublicKeyCredentialOption(request)));
            manager.getCredentialAsync(activity, ask, null, main,
                    new androidx.credentials.CredentialManagerCallback<androidx.credentials.GetCredentialResponse, androidx.credentials.exceptions.GetCredentialException>() {
                        @Override
                        public void onResult(androidx.credentials.GetCredentialResponse used) {
                            androidx.credentials.Credential credential = used.getCredential();
                            if (credential instanceof androidx.credentials.PublicKeyCredential)
                                answer.answered(null, ((androidx.credentials.PublicKeyCredential) credential).getAuthenticationResponseJson());
                            else answer.answered("That wasn't a passkey", null);
                        }

                        @Override
                        public void onError(androidx.credentials.exceptions.GetCredentialException e) {
                            if (e instanceof androidx.credentials.exceptions.GetCredentialCancellationException) answer.answered(null, null);
                            else answer.answered(passkeyError(e.getType(), e.getMessage()), null);
                        }
                    });
        });
    }

    /** Why Credential Manager couldn't, as a person reads it, with what it said where that's all there is. */
    private static String passkeyError(String type, CharSequence said) {
        if (type.endsWith("NO_CREDENTIAL")) return "This phone has no passkey for this network.";
        if (type.endsWith("NO_CREATE_OPTIONS") || type.endsWith("PROVIDER_CONFIGURATION_ERROR") || type.endsWith("UNSUPPORTED"))
            return "This phone has no passkey provider that works here.";
        return said == null ? type : said.toString();
    }

    private static native void nativePasskey(long key, String error, String credential);

    /** The picture as it's shown: decoded, and turned and flipped as its EXIF orientation says, which `BitmapFactory` leaves. */
    private static android.graphics.Bitmap upright(byte[] image) throws java.io.IOException {
        android.graphics.Bitmap bitmap = android.graphics.BitmapFactory.decodeByteArray(image, 0, image.length);
        if (bitmap == null) return null;
        int orientation = new android.media.ExifInterface(new java.io.ByteArrayInputStream(image)).getAttributeInt(android.media.ExifInterface.TAG_ORIENTATION, android.media.ExifInterface.ORIENTATION_NORMAL);
        android.graphics.Matrix matrix = new android.graphics.Matrix();
        switch (orientation) {
            case android.media.ExifInterface.ORIENTATION_FLIP_HORIZONTAL: matrix.setScale(-1, 1); break;
            case android.media.ExifInterface.ORIENTATION_ROTATE_180: matrix.setRotate(180); break;
            case android.media.ExifInterface.ORIENTATION_FLIP_VERTICAL: matrix.setScale(1, -1); break;
            case android.media.ExifInterface.ORIENTATION_TRANSPOSE: matrix.setRotate(90); matrix.postScale(-1, 1); break;
            case android.media.ExifInterface.ORIENTATION_ROTATE_90: matrix.setRotate(90); break;
            case android.media.ExifInterface.ORIENTATION_TRANSVERSE: matrix.setRotate(-90); matrix.postScale(-1, 1); break;
            case android.media.ExifInterface.ORIENTATION_ROTATE_270: matrix.setRotate(-90); break;
            default: return bitmap;
        }
        return android.graphics.Bitmap.createBitmap(bitmap, 0, 0, bitmap.getWidth(), bitmap.getHeight(), matrix, true);
    }

    private static void scanned(androidx.activity.result.ActivityResult result) {
        org.json.JSONArray files = new org.json.JSONArray();
        if (result.getResultCode() == android.app.Activity.RESULT_OK) {
            com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult scan =
                    com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult.fromActivityResultIntent(result.getData());
            if (scan != null && scan.getPages() != null) {
                for (com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult.Page page : scan.getPages()) files.put(page.getImageUri().getPath());
            }
        }
        nativeScanned(files.toString());
    }

    /**
     * The device's picker of files to open, of `accept`'s kinds (`.png`, `image/*`), one or `multiple`: the system's Photo
     * Picker where every kind is an image, else the document picker. Rust hears what was chosen (`nativeChosen`).
     */
    static void files(org.json.JSONArray accept, boolean multiple) {
        android.webkit.MimeTypeMap types = android.webkit.MimeTypeMap.getSingleton();
        java.util.LinkedHashSet<String> mimes = new java.util.LinkedHashSet<>();
        boolean images = accept.length() > 0;
        for (int at = 0; at < accept.length(); at++) {
            String kind = accept.optString(at).trim().toLowerCase(java.util.Locale.ROOT);
            String mime = kind.startsWith(".") ? types.getMimeTypeFromExtension(kind.substring(1)) : kind;
            if (mime == null || mime.isEmpty()) continue;
            mimes.add(mime);
            images &= mime.startsWith("image/");
        }
        if (images) {
            androidx.activity.result.PickVisualMediaRequest request = new androidx.activity.result.PickVisualMediaRequest.Builder()
                    .setMediaType(androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia.ImageOnly.INSTANCE).build();
            (multiple ? photoMany : photo).launch(request);
        } else {
            (multiple ? documentMany : document).launch(mimes.isEmpty() ? new String[] {"*/*"} : mimes.toArray(new String[0]));
        }
    }

    /**
     * What was chosen, copied where Rust reads it, a file each in order and each with the name it has. A photo of a kind
     * the receiving page may not know (a HEIC) is a JPEG, as the Photo Picker of iOS gives. Rust hears it when they're copied
     * (`nativeChosen`), none if it was cancelled.
     */
    private static void copy(java.util.List<android.net.Uri> chosen) {
        new Thread(() -> {
            org.json.JSONArray files = new org.json.JSONArray();
            java.io.File folder = new java.io.File(activity.getCacheDir(), "files/" + java.util.UUID.randomUUID());
            android.content.ContentResolver resolver = activity.getContentResolver();
            for (android.net.Uri uri : chosen) {
                String name = null;
                try (android.database.Cursor cursor = resolver.query(uri, new String[] {android.provider.OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                    if (cursor != null && cursor.moveToFirst()) name = cursor.getString(0);
                } catch (RuntimeException e) {
                    android.util.Log.w("NativeHost", "a file has no name: " + e);
                }
                String mime = resolver.getType(uri);
                if (name == null || name.isEmpty()) {
                    String extension = android.webkit.MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
                    name = "file-" + (files.length() + 1) + (extension == null ? "" : "." + extension);
                }
                java.io.File directory = new java.io.File(folder, String.valueOf(files.length()));
                directory.mkdirs();
                boolean heic = mime != null && (mime.equals("image/heic") || mime.equals("image/heif"));
                try {
                    if (heic && android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
                        java.io.File file = new java.io.File(directory, (name.contains(".") ? name.substring(0, name.lastIndexOf('.')) : name) + ".jpg");
                        android.graphics.Bitmap bitmap = android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(resolver, uri));
                        try (java.io.OutputStream out = new java.io.FileOutputStream(file)) {
                            bitmap.compress(android.graphics.Bitmap.CompressFormat.JPEG, 90, out);
                        }
                        files.put(file.getPath());
                    } else {
                        java.io.File file = new java.io.File(directory, name);
                        try (java.io.InputStream in = resolver.openInputStream(uri); java.io.OutputStream out = new java.io.FileOutputStream(file)) {
                            byte[] buffer = new byte[8192];
                            for (int read; (read = in.read(buffer)) > 0; ) out.write(buffer, 0, read);
                        }
                        files.put(file.getPath());
                    }
                } catch (java.io.IOException | RuntimeException e) {
                    android.util.Log.w("NativeHost", name + " isn't given to its page: " + e);
                }
            }
            nativeChosen(files.toString());
        }).start();
    }

    /** Images chosen from the picker, copied where Rust reads them: a file each, in the order chosen. */
    private static void chosen(java.util.List<android.net.Uri> images) {
        org.json.JSONArray files = new org.json.JSONArray();
        java.io.File folder = new java.io.File(activity.getCacheDir(), "scans/" + java.util.UUID.randomUUID());
        folder.mkdirs();
        for (android.net.Uri image : images) {
            String extension = android.webkit.MimeTypeMap.getSingleton().getExtensionFromMimeType(activity.getContentResolver().getType(image));
            java.io.File file = new java.io.File(folder, "scan-" + (files.length() + 1) + "." + (extension == null ? "jpg" : extension));
            try (java.io.InputStream in = activity.getContentResolver().openInputStream(image); java.io.OutputStream out = new java.io.FileOutputStream(file)) {
                byte[] buffer = new byte[8192];
                for (int read; (read = in.read(buffer)) > 0; ) out.write(buffer, 0, read);
                files.put(file.getPath());
            } catch (java.io.IOException e) {
                android.util.Log.w("NativeHost", "an image isn't given to its page: " + e);
            }
        }
        nativeScanned(files.toString());
    }

    static float density() {
        return activity.getResources().getDisplayMetrics().density;
    }

    /**
     * How pressed the phone is, as the Compute Pressure API's states, 0 nominal to 3 critical: its thermal status
     * (Android 10's), light or moderate fair, severe serious and worse critical, and Battery Saver serious, as Android
     * has apps do less then.
     */
    /** The display's refresh rate, in frames a second, or 0 before there's an activity to ask. */
    static float refreshRate() {
        return activity == null ? 0f : activity.getWindowManager().getDefaultDisplay().getRefreshRate();
    }

    static int pressure() {
        android.os.PowerManager power = activity == null ? null : activity.getSystemService(android.os.PowerManager.class);
        if (power == null) return 0;
        int state = 0;
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
            int thermal = power.getCurrentThermalStatus();
            if (thermal >= android.os.PowerManager.THERMAL_STATUS_CRITICAL) state = 3;
            else if (thermal >= android.os.PowerManager.THERMAL_STATUS_SEVERE) state = 2;
            else if (thermal >= android.os.PowerManager.THERMAL_STATUS_LIGHT) state = 1;
        }
        return power.isPowerSaveMode() ? Math.max(state, 2) : state;
    }

    private static void changed() {
        if (back != null) back.setEnabled(!open.isEmpty() || root != null);
        if (changed != null) changed.run();
    }

    /** Switches Android's audio to voice communication and asks for RECORD_AUDIO if not yet granted: its answer is `nativeMicrophone`'s. */
    static boolean ensureMicrophone() {
        if (activity == null) return false;
        android.media.AudioManager audio = activity.getSystemService(android.media.AudioManager.class);
        if (audio != null) {
            audio.setMode(android.media.AudioManager.MODE_IN_COMMUNICATION);
            audio.setSpeakerphoneOn(true);
        }
        if (androidx.core.content.ContextCompat.checkSelfPermission(activity, android.Manifest.permission.RECORD_AUDIO)
                == android.content.pm.PackageManager.PERMISSION_GRANTED) {
            return true;
        }
        microphone.launch(android.Manifest.permission.RECORD_AUDIO);
        return false;
    }

    /** Returns Android's audio routing to normal once a voice ends. */
    static void releaseAudio() {
        if (activity == null) return;
        android.media.AudioManager audio = activity.getSystemService(android.media.AudioManager.class);
        if (audio != null) {
            audio.setSpeakerphoneOn(false);
            audio.setMode(android.media.AudioManager.MODE_NORMAL);
        }
    }

    private static native void nativeAttach(boolean dark, boolean reduced, float fontScale);
    private static native void nativeMicrophone(boolean granted);
    private static native void nativeScanned(String files);
    private static native void nativeChosen(String files);
    private static native void nativeCodeRead(String text, long error);
    private static native void nativeTextDetected(long key, String error, String texts);
    private static native void nativeTilted(double alpha, double beta, double gamma);
    private static native void nativeAppearance(boolean dark, boolean reduced, float fontScale);
}
