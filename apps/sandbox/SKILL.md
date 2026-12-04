---
name: sandbox
description: Read when an untrusted app can't reach something, or before deciding whether to deploy an app trusted or untrusted.
metadata:
  title: "Sandbox"
  subtitle: "Apps you don't know, kept apart"
  about: "Runs apps you don't fully trust walled off from your machines, with only what you let them have."
  category: Admin
---

An untrusted app runs behind its server's own sandbox, a container of its own (Podman, or bubblewrap on the Cloudflare fallback): it reaches only what One Core hands
it, and the tools and hosts its `permissions/0` names, with no network, none of the server's files and 1 GB of memory at
most. When one can't reach something, it's that its permissions don't name it; an app runs trusted, with its server's
full access, where it comes from a repo of this network, or an owner added it for the network or a group from a git URL.

A server whose machine can't make that sandbox (no Podman) says what it lacks, in `services` and in Device Activity, and
runs untrusted apps once it has it.
