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
    id: "websocket-order",
    says: "A WebSocket's messages arrive in the order they were sent, over one TCP connection, before its close.",
    doc: "https://www.rfc-editor.org/rfc/rfc6455#section-5.4",
    rulesOut: "a server's report reaching the relay after its connection closed (`going`, then `restarting`, in `checks/update.ts`)",
  },
  {
    id: "server-ready-answers",
    says: "A server says it's running, so it's ready at the edge, only once its apps have started and it answers calls (`OneCore.Release.running/0`, called from `OneCore.Application`).",
    doc: "core/server/lib/one_core/application.ex",
    rulesOut: "the network's update taking a server that's still starting its apps as cover (`answersLate` in `checks/update.ts` shows what breaks without it)",
  },
  {
    id: "server-heartbeat-works",
    says: "A server answers the relay's heartbeat only while its liveness check passes, which signs, reads servers' presence through the cache calls share, and asks its apps' process, each within 10 s, every 15 s; one that fails it for 5 minutes restarts (`OneCore.Liveness`).",
    doc: "core/server/lib/one_core/liveness.ex",
    rulesOut: "a server that hung staying connected and ready at the relay, and cover in the update, for good (`keepsHung` in `checks/update.ts` shows what breaks without it)",
  },
];
