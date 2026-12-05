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
    id: "asset-whole",
    says: "A request for one of the edge's static assets answers with that file's bytes from one deployed version, whole. A request for another asset, a moment later, may answer from another version: a deploy lands between the two, or a gradual one has both versions live.",
    doc: "https://developers.cloudflare.com/workers/static-assets/",
    rulesOut: "an app reading two of the page's files and getting two builds' (`update.json` and its signature, in the app's page update): what it reads together is one file, `update.signed.json`",
  },
  {
    id: "do-alarm",
    says: "A Durable Object's alarm runs at least once after the time it's set for, and is retried when alarm() throws.",
    doc: "https://developers.cloudflare.com/durable-objects/api/alarms/",
    rulesOut: "the network's update never waking for a deadline it set (`checks/update.ts` lets time pass to it)",
  },
  {
    id: "do-rpc-cron",
    says: "A call from one Worker's Durable Object to another's (`Presence.tell` to `Fallback.look`) may fail or never arrive, and a Worker's cron trigger runs its scheduled handler each minute its expression names, whatever else was or wasn't sent.",
    doc: "https://developers.cloudflare.com/durable-objects/best-practices/error-handling/, https://developers.cloudflare.com/workers/configuration/cron-triggers/",
    rulesOut: "the fallback server's start depending on being told: `checks/fallback.ts` has every telling lost as well as delivered, and no time passes beyond `SAFETY` without its look, which the cron makes",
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
    rulesOut: "requests finding no server without the fallback hearing of it (`checks/fallback.ts`: any a client makes that finds none sets `unserved`, as 530, 502 and 503 do in `reached`), and the tunnel losing its last server unseen (`Presence.probe`, which a server refuses with 403, never 530)",
  },
  {
    id: "tunnel-silent",
    says: "Cloudflare keeps a replica whose cloudflared stopped answering, as one whose machine froze or lost its network, for a minute or more, answering requests sent to it 502 or not at all, until it drops it and answers 530 (4 Dec: a frozen server's for over 77 s). No doc bounds how long.",
    doc: "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/troubleshoot-tunnels/common-errors/#502-bad-gateway",
    rulesOut: "the fallback waiting for a 530 that may come late: `Presence.probe` takes 502 or no answer for `DEAD` as none (`checks/fallback.ts`, mutant: only Cloudflare's 530 is no replica)",
  },
  {
    id: "tunnel-502",
    says: "A tunnel's replica that can't reach its origin service, as one whose server closed its port, answers 502 Bad Gateway, and Cloudflare goes on sending it requests until its cloudflared disconnects, which a stopping one does only after its grace period.",
    doc: "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/troubleshoot-tunnels/common-errors/#502-bad-gateway",
    rulesOut: "a call reaching a stopping server's replica after its origin closed being lost: the edge holds and tries it again as it does one finding none (`forward` in `origin.ts`), since a server's origin never answers 502 itself, so nothing ran",
  },
  {
    id: "server-says-last-call",
    says: "A server says when it last took a call each time it says what it is, as its program stops too, as that changes its status (`OneCore.Servers.say/0`, which `OneCore.Release` has it do on each change); a program that restarted says none until it takes one, as it's kept in the program's memory.",
    doc: "core/server/lib/one_core/servers.ex",
    rulesOut: "the fallback taken as idle and stopped right after its program restarted onto an update: `Presence.report` keeps the last call it was told (`checks/fallback.ts`, mutant: Presence forgets the calls a server's program took before it restarted)",
  },
  {
    id: "container-clock",
    says: "In the fallback's Cloudflare Container, a Firecracker microVM with its own kernel, no time service runs and no systemd booted it, so the kernel may never say its clock is synchronised (`adjtimex` keeps TIME_ERROR) and `time-sync.target` is never reached: the server starts there without waiting for either (`synchronised` in `clients/cli/src/serving.rs`), as it does for anything else only a booted host gives. Missing on 3 Dec: the server waited for the clock until it was stopped, every time.",
    doc: "https://www.freedesktop.org/software/systemd/man/latest/systemd.special.html#time-sync.target, https://developers.cloudflare.com/containers/concepts/architecture/, https://github.com/firecracker-microvm/firecracker/blob/main/FAQ.md",
    rulesOut: "a fallback that was started never answering (`checks/fallback.ts`: a container that's started answers by its next look)",
  },
  {
    id: "presence-notices",
    says: "A server that says nothing for 45 s is gone at `Presence`, which looks every 15 s (`relay/presence.ts`, `SILENT`), so one that went without a word is ready there for 60 s at most.",
    doc: "core/edge/relay/presence.ts",
    rulesOut: "a server that went without a word covering for the fallback for good (`NOTICED` in `checks/fallback.ts`)",
  },
  {
    id: "network-stalls",
    says: "A connection to the network (GitHub's release index and downloads, the presigner, the bucket) may stay open with nothing coming, which nothing ends but a deadline of the request's own. The fallback's start asks only within one (`curl --max-time` and `--speed-time` in `fallback/image/entrypoint.sh`, `RELEASED_WITHIN` in `clients/cli/src/serving/membership.rs`, `STALLED` for a build), so a start that stalls fails, and its next look starts it again.",
    doc: "https://curl.se/docs/manpage.html#--max-time, https://docs.rs/reqwest/latest/reqwest/struct.RequestBuilder.html#method.timeout",
    rulesOut: "a fallback that was started never answering because its start waited on a stalled connection for good (`checks/fallback.ts`: a container that's started answers by its next look, or its start fails and `look` starts it again)",
  },
  {
    id: "do-one-instance",
    says: "Each Durable Object id has one instance alive in the world at a time, so its storage is read and written by one place, in the order its requests run, with storage writes made before a response is sent durable by then (output gates).",
    doc: "https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/, https://blog.cloudflare.com/durable-objects-easy-fast-correct-choose-three/",
    rulesOut: "two network servers each told they're the network's active server in the same epoch (`checks/active.ts` takes each look as one step on one `Presence`)",
  },
  {
    id: "container-destroyed",
    says: "A Durable Object's Container stops when the object destroys it (`ctx.container.destroy()`), and the object's alarm runs at least once after the time it's set for: so the network's deployer stops a deploy by its `until`, less `STOP`, by Cloudflare's clock, whatever the Container's own says to `deploy.js`.",
    doc: "https://developers.cloudflare.com/containers/platform-details/durable-object-methods/, https://developers.cloudflare.com/durable-objects/api/alarms/",
    rulesOut: "an edge deploy still running when the network's update, at its `until`, has the next start (`checks/edge-deploys.ts` takes a deploy as stopped by then)",
  },
  {
    id: "container-sigterm",
    says: "`destroy()` stops a Container immediately, with no graceful shutdown period; `signal(15)` sends SIGTERM, after which `monitor()` settles once it has stopped.",
    doc: "https://developers.cloudflare.com/containers/api/durable-object-container/#destroy",
    rulesOut: "an app's container, GreptimeDB's, stopped by its server with no time to flush its tables, losing what it held only in its write-ahead log (PTC, 5 Dec: 09:32 to 11:20Z)",
  },
  {
    id: "container-max-instances",
    says: "A Container's start that would take its application past `max_instances` fails, and says so only to `monitor()`, as `start()` returns before the Container is up; a Container that's being stopped is still one of them until it's stopped. Seen on 4 Dec, both networks: six deploys' starts, each within 2 s of the Container of the deploy before being destroyed, with `max_instances` 1, failed with \"There is no container instance that can be provided to this Durable Object, try again later\", and the deployer, finding its Container not running 15 s later, said it \"stopped without saying how it went\".",
    doc: "https://developers.cloudflare.com/workers/wrangler/configuration/#containers, https://developers.cloudflare.com/containers/platform-details/durable-object-methods/",
    rulesOut: "a deploy starting right after another's failing for want of an instance: the deployer has one more than a deploy needs (`max_instances` 2), and one that still fails is said as `monitor` says it and tried again by the update's own alarm (`checks/edge-deploys.ts`: the Container stopping again and again)",
  },
];
