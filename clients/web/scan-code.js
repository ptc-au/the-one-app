// A page's `scanCode` in a browser: the computer's or phone's camera, shown full-window under a Cancel button, reading
// the first QR code it sees. The browser's own `BarcodeDetector` reads it where there is one (Chrome on Android and
// macOS, Safari), and jsQR where there isn't (Firefox, Chrome on Windows and Linux). It runs in the client's own page
// or in a page shown by itself, never in an app's frame, which has no origin of its own to ask for the camera from
// (`host.js`'s `sandbox`). Its errors carry what `scanCode` in the UI library says: `CAMERA_REFUSED` where the camera is refused,
// `NO_CAMERA` where there is none.

/** Whether this browser has a camera to ask for. → a promise of it. */
export async function hasCamera() {
  if (!navigator.mediaDevices?.getUserMedia || !navigator.mediaDevices.enumerateDevices) return false
  return (await navigator.mediaDevices.enumerateDevices().catch(() => [])).some((device) => device.kind === "videoinput")
}

/** An error `scanCode` throws, as `google.rpc.Status` says it, which `scanCode` in the UI library reads: `code` is a canonical code, `reason` what's wrong. @param {number} code @param {string} reason @param {string} message */
const failed = (code, reason, message) =>
  Object.assign(new Error(message), { code: -32000, data: { code, message, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "client", metadata: {} }] } })

/** The camera's stream, or why not. */
async function opened() {
  try {
    return await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false })
  } catch (error) {
    const name = /** @type {Error} */ (error).name
    if (name === "NotAllowedError" || name === "SecurityError") throw failed(7, "CAMERA_REFUSED", "The camera is off for this page")
    if (name === "NotFoundError" || name === "OverconstrainedError") throw failed(5, "NO_CAMERA", "This device has no camera")
    throw error
  }
}

/** A reader of a video's frames: the browser's, or jsQR over a canvas. → a function from a video to a code's text, if it sees one. */
async function reader() {
  const Detector = /** @type {any} */ (globalThis).BarcodeDetector
  if (Detector && (await Detector.getSupportedFormats?.())?.includes("qr_code")) {
    const detector = new Detector({ formats: ["qr_code"] })
    return async (/** @type {HTMLVideoElement} */ video) => (await detector.detect(video))[0]?.rawValue
  }
  const { default: jsQR } = await import("jsqr")
  const canvas = document.createElement("canvas")
  const context = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d", { willReadFrequently: true }))
  return (/** @type {HTMLVideoElement} */ video) => {
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    context.drawImage(video, 0, 0)
    return jsQR(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)?.data
  }
}

/** Shows the camera over the window until it reads a QR code. → its text, none where it was cancelled. */
export async function scanCode() {
  const stream = await opened()
  const overlay = document.createElement("div")
  overlay.setAttribute("role", "dialog")
  overlay.setAttribute("aria-modal", "true")
  overlay.setAttribute("aria-label", "Scan a code")
  overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:#000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;color:#fff;font:16px system-ui,sans-serif"
  const video = Object.assign(document.createElement("video"), { srcObject: stream, muted: true, playsInline: true })
  video.style.cssText = "flex:1;min-height:0;width:100%;object-fit:cover"
  const hint = Object.assign(document.createElement("div"), { textContent: "Point the camera at a QR code" })
  hint.style.cssText = "padding:0 16px"
  const cancel = Object.assign(document.createElement("button"), { type: "button", textContent: "Cancel" })
  cancel.style.cssText = "margin:0 0 max(24px,env(safe-area-inset-bottom));padding:10px 24px;border:0;border-radius:999px;background:#fff;color:#000;font:inherit;cursor:pointer"
  overlay.append(video, hint, cancel)
  document.body.append(overlay)
  cancel.focus()
  try {
    await video.play()
    const read = await reader()
    return await new Promise((done, failed) => {
      // Each frame the camera gives is read, as the browser says it's shown (`requestVideoFrameCallback`), once the
      // read before it has ended.
      let frame = 0
      let ended = false
      const stop = (/** @type {string | undefined} */ text) => ((ended = true), video.cancelVideoFrameCallback(frame), removeEventListener("keydown", pressed, true), done(text))
      const pressed = (/** @type {KeyboardEvent} */ event) => event.key === "Escape" && (event.stopPropagation(), stop(undefined))
      addEventListener("keydown", pressed, true)
      cancel.onclick = () => stop(undefined)
      const next = () => (frame = video.requestVideoFrameCallback(shown))
      const shown = async () => {
        try {
          const text = await read(video)
          if (text) stop(text)
          else if (!ended) next()
        } catch (error) {
          failed(error)
        }
      }
      next()
    })
  } finally {
    for (const track of stream.getTracks()) track.stop()
    overlay.remove()
  }
}
