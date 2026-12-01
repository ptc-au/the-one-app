// The words the UI library says itself and how it reads a tool's error, which every client has, a native host's too.
import { createStore } from "solid-js"
import { Code, requestId, type RpcStatus } from "./status.ts"

/// The few words the UI library says itself, in English until a page says otherwise with `words`.
export const [messages, setMessages] = createStore({
  back: "Back",
  cantShowPage: "Can't show this page",
  cantShowHere: (what: string) => `Can't show this ${what.toLowerCase()} here yet`,
  cancel: "Cancel",
  chooseDate: "Choose a Date",
  chooseFiles: "Choose Files…",
  clear: "Clear",
  close: "Close",
  copied: "Copied",
  copy: "Copy",
  details: "Details",
  dropFiles: "Drop files here",
  dropToAdd: "Drop to add",
  exitFullScreen: "Exit Full Screen",
  everyDevice: "Mac, Windows, Linux, iPhone, Android",
  forward: "Forward",
  fullScreen: "Full Screen",
  getTheApp: "Get the App",
  hideDetails: "Hide Details",
  loading: "Loading",
  more: "More",
  nextMonth: "Next Month",
  nextTip: "Next Tip",
  notifications: "Notifications",
  notDrawnHere: "This One App doesn't draw it yet. It shows in a browser.",
  ok: "OK",
  previousMonth: "Previous Month",
  previousTip: "Previous Tip",
  progress: "Progress",
  reorder: (item: string) => `Reorder ${item}`,
  reorderHint: "Space to pick up, then the arrows to move",
  reordered: (step: "grab" | "move" | "drop" | "cancel", item: string, position: number, of: number) =>
    step === "grab" ? `Picked up ${item}, position ${position} of ${of}.` : step === "move" ? `${item}, position ${position} of ${of}.` : step === "drop" ? `Dropped ${item} at position ${position} of ${of}.` : `Moved ${item} back to position ${position} of ${of}.`,
  askAnOwner: "Ask an owner to share it with you.",
  showDetails: "Show Details",
  setUpWithPasskey: "Set Up with Passkey",
  signIn: "Sign In",
  stepDone: (step: string) => `${step}, done`,
  stepOf: (step: number, of: number) => `Step ${step} of ${of}`,
  tipOf: (tip: number, of: number) => `Tip ${tip} of ${of}`,
  tips: "Tips",
  tryAgain: "Try Again",
  updateOneApp: "Update the One App",
})

/// What a person reads of a tool's error: its first paragraph. What follows a blank line is for an agent, as MCP's
/// text is the model's: which tool to call next, or what went wrong inside an app.
export const readable = (error: string): string => error.split(/\n\s*\n/, 1)[0]

/// What an error is, as what can be done about it. A device told it's nobody's (JSON-RPC's `-32003` from One Core)
/// signs in; a call refused what it reached (`OneCore.Call.reach`, whose sentence a tool's error carries as text, as MCP
/// has no code for one) is asked of whoever owns it; a call that needs the person's own key, which no server holds
/// until their passkey hands it over (`Encryption`'s sentence, as text too), sets it up with their passkey; a client
/// that doesn't know what the page asked (`-32601`) is older than the page; any other, a network or a server that isn't
/// answering, may be tried again.
/// Where the error says what kind it is (`error.status`, `google.rpc.Status`), that decides: `UNAUTHENTICATED` signs in,
/// `PERMISSION_DENIED` asks whoever owns it.
export const kind = (error: unknown): "signedOut" | "noAccess" | "noKey" | "older" | "again" => {
  const { code, status } = (error ?? {}) as { code?: number; status?: RpcStatus }
  const said = readable(whole(error))
  if (status?.code === Code.UNAUTHENTICATED || code === -32003) return "signedOut"
  if (code === -32601) return "older"
  if (status?.code === Code.PERMISSION_DENIED || said === "You don't have access to this.") return "noAccess"
  return said === "Your key isn't set up on a server yet." ? "noKey" : "again"
}

/// All of an error a screen shows: what a tool said, whole, where it's an `Error` `call` threw (its `cause`), or
/// the text itself. What was thrown that says nothing is named, with where it was thrown from, so Show Details always
/// says something to copy for an agent or for support.
export const whole = (error: unknown): string => {
  const said = error instanceof Error ? (typeof error.cause === "string" && error.cause) || error.message : typeof error === "string" ? error : undefined
  // The call's trace id, which Telemetry finds it by, where the error says it (`RequestInfo`).
  const traced = requestId((error as { status?: RpcStatus } | undefined)?.status)
  if (said) return traced ? `${said}\n\nTrace ID: ${traced}` : said
  const what = error instanceof Error ? `${error.name} with no message` : `${JSON.stringify(error) ?? String(error)}`
  const stack = error instanceof Error && error.stack
  return `It threw ${what}${stack ? `, from:\n${stack}` : ""}`
}

// `words({ back: "Zurück", cancel: "Abbrechen", close: "Schließen" })`: says the UI library's own words in the user's
// language, once, for every component on the page. A word the UI library doesn't say throws the words it does.
export function words(theirs: Partial<Record<keyof typeof messages, string>>): void {
  for (const name in theirs) if (!(name in messages)) throw new Error(`The UI library has no word "${name}". It has: ${Object.keys(messages).join(", ")}`)
  setMessages((words) => void Object.assign(words, theirs))
}
