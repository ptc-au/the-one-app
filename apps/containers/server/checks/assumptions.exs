# What apps' containers rely on from Podman and the machine, each with the doc that states it. `on_demand.exs` and
# `sessions.exs` check against these and nothing more; anything not here is the environment's nondeterministic choice,
# and the code has to be right without it, or says it isn't.
[
  %{
    id: "podman-rm",
    says: "A container run with `--rm` is removed once it exits.",
    doc: "https://docs.podman.io/en/latest/markdown/podman-run.1.html#rm",
    rules_out: "a program's container (`OneCore.Container.open/4`) left behind after its program ended"
  },
  %{
    id: "podman-passthrough",
    says:
      "With `--log-driver passthrough`, the container's standard streams are the Podman client's own, passed " <>
        "straight to it, and nothing is logged.",
    doc: "https://docs.podman.io/en/latest/markdown/podman-run.1.html#log-driver-driver",
    rules_out: "a program's input not ending as its caller's port closes, or what it says kept on disk"
  },
  %{
    id: "podman-rm-force",
    says: "`podman rm --force` stops and removes a container whether it's made or running.",
    doc: "https://docs.podman.io/en/latest/markdown/podman-rm.1.html#force-f",
    rules_out: "a closed or swept container left made, to be started later"
  },
  %{
    id: "sigkill",
    says: "A process sent SIGKILL ends at once, and does nothing more.",
    doc: "https://man7.org/linux/man-pages/man7/signal.7.html",
    rules_out: "a Podman client killed by `close` going on to make or start its container"
  },
  %{
    id: "podman-sdnotify",
    says: "Podman passes the systemd socket `NOTIFY_SOCKET` names on to a container, unless told not to.",
    doc: "https://docs.podman.io/en/latest/markdown/podman-run.1.html#sdnotify-container-conmon-healthy-ignore",
    rules_out: "running a container with the server's `NOTIFY_SOCKET` in Podman's environment"
  },
  %{
    id: "cgroup-no-internal-process",
    says:
      "Non-root cgroups can distribute domain resources to their children only when they don't have any processes " <>
        "of their own. ... The root cgroup is exempt from this restriction.",
    doc: "https://docs.kernel.org/admin-guide/cgroup-v2.html#no-internal-process-constraint",
    rules_out:
      "a program's container on the Cloudflare fallback (`OneCore.Container.Bubblewrap`) held to its memory while the " <>
        "fallback's own processes sit in the cgroup above it: they move to `init` first (`core/edge/fallback/image/entrypoint.sh`)"
  },
  %{
    id: "cgroup-kill",
    says: "Writing \"1\" to the file causes the cgroup and all descendant cgroups to be killed.",
    doc: "https://docs.kernel.org/admin-guide/cgroup-v2.html (cgroup.kill)",
    rules_out: "a program's container on the Cloudflare fallback outliving its `close`, with anything it started"
  }
]
