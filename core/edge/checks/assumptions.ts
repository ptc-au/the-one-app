// What the edge relies on from outside its own code, each with the doc that states it. Anything not here is the
// environment's nondeterministic choice, and the code has to be right without it.

export const assumptions = [
  {
    id: "r2-cors",
    says: "A bucket's CORS rules decide which origins may fetch and send its objects from a browser: a response to a request from an origin a rule allows carries Access-Control-Allow-Origin, and one from any other doesn't.",
    doc: "https://developers.cloudflare.com/r2/buckets/cors/",
    rulesOut: "a browser's fetch of a presigned link succeeding with no rule for its origin, or failing with one",
  },
  {
    id: "do-alarm",
    says: "A Durable Object's alarm runs at least once after the time it's set for, and is retried when alarm() throws.",
    doc: "https://developers.cloudflare.com/durable-objects/api/alarms/",
    rulesOut: "the network's update never waking for a deadline it set (`checks/update.ts` lets time pass to it)",
  },
  {
    id: "server-ready-answers",
    says: "A server says it's running, so it's ready at the edge, only once its apps have started and it answers calls (`OneCore.Release.running/0`, called from `OneCore.Application`).",
    doc: "core/server/lib/one_core/application.ex",
    rulesOut: "the network's update taking a server that's still starting its apps as cover (`answersLate` in `checks/update.ts` shows what breaks without it)",
  },
  {
    id: "server-heartbeat-works",
    says: "A server says what it is at the edge, which is how it's here, only as its liveness check passes, which signs, reads servers' presence through the cache calls share, and asks its apps' process, each within 10 s, every 15 s; one that fails it for 5 minutes restarts (`OneCore.Liveness`).",
    doc: "core/server/lib/one_core/liveness.ex",
    rulesOut: "a server that hung staying here and ready at the edge, and cover in the update, for good (`keepsHung` in `checks/update.ts` shows what breaks without it)",
  },
  {
    id: "tunnel-530",
    says: "Cloudflare answers a request to a tunnel with no connected replica with error 1033, status 530.",
    doc: "https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1033/",
    rulesOut: "calls finding no server without the fallback hearing of it (`checks/fallback.ts`: a call that finds none sets `unserved`)",
  },
  {
    id: "presence-notices",
    says: "A server that says nothing for 45 s is gone at `Presence`, which looks every 15 s (`relay/presence.ts`, `SILENT`), so one that went without a word is ready there for 60 s at most.",
    doc: "core/edge/relay/presence.ts",
    rulesOut: "a server that went without a word covering for the fallback for good (`NOTICED` in `checks/fallback.ts`)",
  },
];
