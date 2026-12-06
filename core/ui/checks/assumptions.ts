// What a page's calls rely on from outside the UI library's own code, each with the doc that states it; anything
// not here is the environment's nondeterministic choice, and `request.ts` (the machine) has to be right without it.

export const assumptions = [
  {
    id: "timer-fires",
    says: "A timer set with setTimeout runs its handler once, no sooner than the delay it was given.",
    doc: "https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#timers",
    rulesOut: "a retry or a deadline that never comes (`checks/request.ts` lets time pass only to the next timer due)",
  },
  {
    id: "writes-keyed",
    says: "A server runs a write once per idempotency key, answers one asked again what it answered when done (a secret's only to the device that asked, which opens it), says ABORTED (WRITE_NOT_RUN) while another runs it, and keeps nothing of one that never began (UNAVAILABLE: no server answered).",
    doc: "core/runtime/src/serve/writes.rs",
    rulesOut: "a write retried with its key running twice (`checks/request.ts`'s server)",
  },
  {
    id: "client-answers",
    says: "The client answers every request a page makes, with an answer or an error: a connection that goes silent errors after SILENT.",
    doc: "core/client/src/transport.rs",
    rulesOut: "an attempt on its way forever; a frozen server is heard as an error (`unanswered` in `checks/request.ts`)",
  },
  {
    id: "connection-said",
    says: "The client tells a page its connection (`online`, `offline`, `reconnecting`, `waking`) as it changes, in `ui/notifications/host-context-changed`.",
    doc: "clients/app/page/bridge.js",
    rulesOut: "a paused request never told the device is back (it then fails at its deadline)",
  },
]
