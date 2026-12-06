// What the edge relies on from outside its own code, each with the doc that states it. Anything not here is the
// environment's nondeterministic choice, and the code has to be right without it.

export const assumptions = [
  {
    id: "do-websocket-auto-response",
    says: "A Durable Object's runtime answers a message on a WebSocket it accepted that matches its auto-response's request with its response, without waking the object, and keeps when it last did (`getWebSocketAutoResponseTimestamp`), only while that WebSocket is attached to it: a forced code update or reset ends the WebSockets of the running instance, which answer nothing after.",
    doc: "https://developers.cloudflare.com/durable-objects/api/state/#setwebsocketautoresponse",
    rulesOut: "a server having its ping answered later than the edge knows it answered one (`checks/keepalive.ts`), so it stops writing within `KEEPALIVE` of the edge's last answer",
  },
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
    id: "do-reset-retryable",
    says: "A call to a Durable Object that fails because a deploy reset it (`Durable Object reset because its code was updated.`) or its connection broke has an error with `retryable` true, and asking again on a new stub reaches the object on its new code. An error with `overloaded` true says the object is shedding load, and asking again makes it worse.",
    doc: "https://developers.cloudflare.com/durable-objects/best-practices/error-handling/",
    rulesOut: "a deploy of the edge failing the calls running in its objects (`durable.ts` asks again where `retryable` and not `overloaded`, and only where the call is safe to repeat)",
  },
  {
    id: "do-rpc-cron",
    says: "A call from one Worker's Durable Object to another's (`Presence.tell` to `Server.look`) may fail or never arrive, and a Worker's cron trigger runs its scheduled handler each minute its expression names, whatever else was or wasn't sent.",
    doc: "https://developers.cloudflare.com/durable-objects/best-practices/error-handling/, https://developers.cloudflare.com/workers/configuration/cron-triggers/",
    rulesOut: "the Cloudflare server's start depending on being told: `checks/server.ts` has every telling lost as well as delivered, and no time passes beyond `SAFETY` without its look, which the cron makes",
  },
  {
    id: "server-ready-answers",
    says: "A server says it's running, so it's ready at the edge, only once its apps have started and it answers calls (`core/runtime/src/bin/serve.rs`, called from `core/runtime/src/serve/mod.rs`'s `start`).",
    doc: "core/runtime/src/bin/serve.rs",
    rulesOut: "the network's update taking a server that's still starting its apps as cover (`answersLate` in `checks/update.ts` shows what breaks without it)",
  },
  {
    id: "server-heartbeat-works",
    says: "A server whose isolates stop answering is restarted by systemd within 5 minutes: it tells systemd it's well only once each of its isolates' threads answers through its async runtime, asked from a thread of its own every half of `WatchdogSec` (`core/runtime/src/serve/watchdog.rs`), and its unit says `WatchdogSec` (`core/client/src/system.rs`); restarted, its WebSocket at the edge ends.",
    doc: "https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#WatchdogSec=",
    rulesOut: "a server that hung staying here and ready at the edge, and cover in the update, for good (`keepsHung` in `checks/update.ts` shows what breaks without it)",
  },
  {
    id: "tunnel-530",
    says: "Cloudflare answers a request to a tunnel with no connected replica with error 1033, status 530.",
    doc: "https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1033/",
    rulesOut: "requests finding no server without the Cloudflare server hearing of it (`checks/server.ts`: any a client makes that finds none sets `unserved`, as 530, 502 and 503 do in `reached`), and the tunnel losing its last server unseen (`Presence.probe`, which a server refuses with 403, never 530)",
  },
  {
    id: "tunnel-silent",
    says: "Cloudflare keeps a replica whose cloudflared stopped answering, as one whose machine froze or lost its network, for a minute or more, answering requests sent to it 502 or not at all, until it drops it and answers 530 (4 Dec: a frozen server's for over 77 s). No doc bounds how long.",
    doc: "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/troubleshoot-tunnels/common-errors/#502-bad-gateway",
    rulesOut: "the Cloudflare server waiting for a 530 that may come late: `Presence.probe` takes 502 or no answer for `DEAD` as none (`checks/server.ts`, mutant: only Cloudflare's 530 is no replica)",
  },
  {
    id: "tunnel-502",
    says: "A tunnel's replica that can't reach its origin service, as one whose server closed its port, answers 502 Bad Gateway, and Cloudflare goes on sending it requests until its cloudflared disconnects, which a stopping one does only after its grace period.",
    doc: "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/troubleshoot-tunnels/common-errors/#502-bad-gateway",
    rulesOut: "a call reaching a stopping server's replica after its origin closed being lost: the edge holds and tries it again as it does one finding none (`forward` in `origin.ts`), since a server's origin never answers 502 itself, so nothing ran",
  },
  {
    id: "request-signal",
    says: "With `enable_request_signal`, a Worker's `request.signal` aborts once its client disconnects, as an MCP client whose own timeout ended or a service done waiting for a webhook does; a Service binding's RPC carries no `AbortSignal`.",
    doc: "https://developers.cloudflare.com/workers/configuration/compatibility-flags/, https://developers.cloudflare.com/workers/runtime-apis/rpc/#supported-types",
    rulesOut: "a held call outliving its caller, or being cut off before its caller gives up: the edge holds one until its caller goes (`forward` in `origin.ts`), and one over RPC, which can't say, for `HOLD`",
  },
  {
    id: "server-says-last-call",
    says: "A server says when a person last asked it something each time it says what it is, and at its next ping once one did (`core/runtime/src/serve/daemon.rs`'s `presence`, which `core/runtime/src/serve/presence.rs` sends); a program that restarted says none until it takes one, as it's kept in the program's memory.",
    doc: "core/runtime/src/serve/daemon.rs",
    rulesOut: "the Cloudflare server taken as idle and stopped right after its program restarted onto an update: `Presence.report` keeps the last call it was told (`checks/server.ts`, mutant: Presence forgets the calls a server's program took before it restarted)",
  },
  {
    id: "container-clock",
    says: "In the Cloudflare server's Cloudflare Container, a Firecracker microVM with its own kernel, no time service runs and no systemd booted it, so the kernel may never say its clock is synchronised (`adjtimex` keeps TIME_ERROR) and `time-sync.target` is never reached: the server starts there without waiting for either (`synchronised` in `clients/cli/src/serving.rs`), as it does for anything else only a booted host gives. Missing on 3 Dec: the server waited for the clock until it was stopped, every time.",
    doc: "https://www.freedesktop.org/software/systemd/man/latest/systemd.special.html#time-sync.target, https://developers.cloudflare.com/containers/concepts/architecture/, https://github.com/firecracker-microvm/firecracker/blob/main/FAQ.md",
    rulesOut: "a Cloudflare server that was started never answering (`checks/server.ts`: a container that's started answers by its next look)",
  },
  {
    id: "container-keys",
    says: "The Cloudflare server's Container is given only its Worker's secrets and what the edge's `Presence.environment` gives (`server/worker.ts`'s `start`), and `one serve run` serves only on a machine given the bucket's keys (`keyed` in `clients/cli/src/serving/membership.rs`): elsewhere it answers as a device. So the edge gives it the bucket's keys, its own, which it always has, beside what the network's servers last said of their env file (`/relay/environment`). Missing on 6 Dec, twice: personal's Worker had only the tunnels' tokens, so its Cloudflare server answered as a device for hours while no server was on; and PTC's Worker lost the keys Infisical had put in it as it was renamed (`network-fallback` to `network-server`), so PTC didn't wake.",
    doc: "https://developers.cloudflare.com/durable-objects/api/container/",
    rulesOut: "a Cloudflare server that was started never answering (`checks/server.ts`: a container that's started answers by its next look)",
  },
  {
    id: "container-images",
    says: "A Cloudflare Container started by a Durable Object (`durable_object` scheduling policy) runs only an image in the account's own registry (`registry.cloudflare.com`) named by its digest in the Worker's configuration, and a new image reaches a running Worker only as a deploy of it: no registry of another (GitHub's, Docker Hub's) is pulled from at start. So an app's image kept in the bucket (`core/runtime/src/serve/images.rs`) is copied into the registry by a deploy of the edge, which the network's update asks for (`images`).",
    doc: "https://developers.cloudflare.com/containers/guides/image-management/",
    rulesOut: "a kept image the Cloudflare server never has, because no deploy followed it (`checks/edge-deploys.ts`: it ends with every kept image in the live Worker)",
  },
  {
    id: "container-image-count",
    says: "A Worker's configuration takes at most 100 named images for its containers, and the edge's deploy names one for each `containers/<id>.tar` of the network's bucket, so an image no app uses any more has to leave the bucket (`core/runtime/src/serve/images.rs`, `sweep_images`, as an app is deployed over its earlier code).",
    doc: "https://developers.cloudflare.com/containers/guides/image-management/",
    rulesOut: "a network whose deploys fail for having more images than a Worker takes, as apps are deployed again and again (`core/runtime/checks/image_sweep.rs`: every image no app uses goes)",
  },
  {
    id: "registry-size",
    says: "An account's registry at Cloudflare (`registry.cloudflare.com`) holds at most 50 GB of images, and a release's server runtime is about 160 MB of it. Whether the `sha256:` artifacts Cloudflare makes for each image (`application/vnd.cloudchamber.btrfs-chain.v1`, 180 to 540 MB of layers each, which a delete refuses) count toward it is not said: the limits and image-management pages (6 Dec) and the Containers API (`/containers/me`, `/containers/usage`: no registry size) don't say, so the code is right either way. To know, ask Cloudflare: do the btrfs-chain artifacts of the registry count toward the 50 GB image storage limit, and how are they deleted once their image is?",
    doc: "https://developers.cloudflare.com/containers/platform-details/limits/",
    rulesOut: "an account whose deploys fail for a full registry as releases add images nothing removes (`checks/registry.ts`: after each deploy only the live deployment's images, and those of the one before it that a rollback goes to, stay)",
  },
  {
    id: "registry-delete",
    says: "Deleting an image by its tag (`DELETE /v2/<account>/<repository>/manifests/<tag>`) frees its space, and a `PUT /v2/gc/layers` after collects layers nothing names, as `wrangler containers images delete` does. Deleting by digest, while a tag names it, does nothing. The artifact Cloudflare makes for each image (a `sha256:` tag, `application/vnd.cloudchamber.btrfs-chain.v1`) refuses a delete (409) and stays after its image goes.",
    doc: "https://developers.cloudflare.com/containers/platform-details/image-management/",
    rulesOut: "a registry whose images stay as the deployer deletes them (the 409 on Cloudflare's artifacts, measured 6 Dec, is left; no doc says when they go)",
  },
  {
    id: "presence-notices",
    says: "A Durable Object's alarm runs at the time it was set for, or retried soon after, so a server the edge hasn't answered over its WebSocket for 30 s is gone at `Presence`'s alarm then (`relay/holder.ts`, `KEEPALIVE`), and one that went without a word is ready there for about 30 s at most.",
    doc: "https://developers.cloudflare.com/durable-objects/api/alarms/",
    rulesOut: "a server that went without a word covering for the Cloudflare server for good (`NOTICED` in `checks/server.ts`)",
  },
  {
    id: "network-stalls",
    says: "A connection to the network (GitHub's release index and downloads, the presigner, the bucket) may stay open with nothing coming, which nothing ends but a deadline of the request's own. The Cloudflare server's start asks only within one (`curl --max-time` and `--speed-time` in `server-image/entrypoint.sh`, `RELEASED_WITHIN` in `clients/cli/src/serving/membership.rs`, `STALLED` for a build), so a start that stalls fails, and its next look starts it again.",
    doc: "https://curl.se/docs/manpage.html#--max-time, https://docs.rs/reqwest/latest/reqwest/struct.RequestBuilder.html#method.timeout",
    rulesOut: "a Cloudflare server that was started never answering because its start waited on a stalled connection for good (`checks/server.ts`: a container that's started answers by its next look, or its start fails and `look` starts it again)",
  },
  {
    id: "do-one-instance",
    says: "Each Durable Object id has one instance alive in the world at a time, so its storage is read and written by one place, in the order its requests run, with storage writes made before a response is sent durable by then (output gates).",
    doc: "https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/, https://blog.cloudflare.com/durable-objects-easy-fast-correct-choose-three/",
    rulesOut: "two network servers each told they're the network's active server in the same epoch (`checks/active.ts` takes each look as one step on one `Presence`)",
  },
  {
    id: "workflow-terminated",
    says: "A Workflow instance that's terminated (`instance.terminate()`) starts no step after, and the Durable Object's alarm runs at least once after the time it's set for: so the network's deployer stops a deploy by its `until`, less `STOP`, by Cloudflare's clock. A step under way runs to its end, which `deployer/deploy.ts` bounds by starting none within `MARGIN` of `until`, each taking seconds (the first copy of a new runtime's server image about two minutes).",
    doc: "https://developers.cloudflare.com/workflows/build/workers-api/#terminate, https://developers.cloudflare.com/durable-objects/api/alarms/",
    rulesOut: "an edge deploy still running when the network's update, at its `until`, has the next start (`checks/edge-deploys.ts` takes a deploy as stopped by then)",
  },
  {
    id: "container-sigterm",
    says: "`destroy()` stops a Container immediately, with no graceful shutdown period; `signal(15)` sends SIGTERM, after which `monitor()` settles once it has stopped.",
    doc: "https://developers.cloudflare.com/containers/api/durable-object-container/#destroy",
    rulesOut: "an app's container, GreptimeDB's, stopped by its server with no time to flush its tables, losing what it held only in its write-ahead log (PTC, 5 Dec: 09:32 to 11:20Z)",
  },
];
