defmodule ServerDebug do
  @moduledoc """
  Server Debug: Erlang's own ways of looking into an app as it runs on a live server, for whoever deploys it. Its
  processes as observer_cli lists them, its Logger output at every level, and a trace of a function as `:recon_trace`
  gives it. It's for a server that is no Erlang node (`core/server/rel/env.sh.eex`), which nothing attaches to.

  Who may: an `editor` of the app, as for deploying it, and only on its calls for themselves, or for a group or the
  network they own: a trace and a log show what a call was given, which is someone's. The app's own processes,
  kept between calls, are shown too where everyone it's deployed for is that one. An app that says it's sensitive
  (`OneCore.App`) is never looked into. The rule is kept here, on the server; what's shown is picked in the VM the
  app's code runs in, the server's or, for an untrusted app, its sandbox's, by `ServerDebug.Probe`.
  """
  @behaviour OneCore.App

  alias OneCore.{Call, Hooks, Apps, Sandbox, Server, Servers, User}
  alias OneCore.Apps.Version
  alias ServerDebug.Probe

  require Logger

  @impl true
  def icon, do: "icon.svg"

  @impl true
  def requires, do: %{"core" => ">= 0.38.0"}

  @impl true
  def tools do
    common = %{
      app: %{type: "string", description: "The app, by the name you find it by: agent-memory"},
      subject: %{
        type: "string",
        description: "Whose calls: yours if left out, or a group's or the network's you own (groups/family, network)"
      },
      server: %{
        type: "string",
        description: "The server to look on, by its machine's name or its key. Left out, one that runs the app"
      }
    }

    takes = fn more, required ->
      %{type: "object", properties: Map.merge(common, more), required: ["app" | required]}
    end

    # Each answer says which app, the build of it that server has, which server and whose calls, with what it found.
    gives = fn more, required ->
      looked = %{
        app: %{type: "string"},
        server: %{type: "string", description: "The server it looked on, by its machine's name or its key"},
        for: %{type: "string", description: "Whose calls"},
        build: %{type: ["string", "null"], description: "The app's build that server has, running or only described there: its commit and generation, `<commit>.<generation>`"}
      }

      %{type: "object", properties: Map.merge(looked, more), required: ["app", "server", "for" | required]}
    end

    [
      %{
        name: "processes",
        read_only: true,
        description:
          "An app's processes on a server, as observer_cli lists them: the top by memory, reductions or message queue, with each one's current function, and the ETS tables they own. Only those running your calls, and the app's own where it's deployed only for whoever `subject` is",
        inputs:
          takes.(
            %{
              sort: %{
                type: "string",
                enum: ["memory", "reductions", "message_queue_len"],
                description: "memory if left out"
              },
              top: %{type: "integer", minimum: 1, maximum: 100, description: "How many: 20 if left out"}
            },
            []
          ),
        outputs: gives.(
          %{
            count: %{type: "integer", description: "How many processes it has"},
            processes: %{
              type: "array",
              description: "The top ones",
              items: %{
                type: "object",
                properties: %{
                  pid: %{type: "string"},
                  name: %{type: ["string", "null"], description: "Its registered name or initial call"},
                  memory: %{type: "integer", description: "In bytes"},
                  reductions: %{type: "integer"},
                  message_queue_len: %{type: "integer"},
                  current_function: %{type: ["string", "null"]}
                },
                required: ["pid", "memory", "reductions", "message_queue_len"]
              }
            },
            tables: %{
              type: "array",
              description: "The ETS tables they own",
              items: %{
                type: "object",
                properties: %{
                  table: %{type: "string"},
                  owner: %{type: "string", description: "Its owner's pid"},
                  size: %{type: "integer", description: "How many objects it holds"},
                  memory: %{type: "integer", description: "In bytes"}
                },
                required: ["table", "owner", "size", "memory"]
              }
            }
          },
          ["count", "processes", "tables"]
        )
      },
      %{
        name: "logs",
        read_only: true,
        description:
          "Follows what an app says to Logger, every level from debug up, as it runs your calls, for up to `minutes` or `lines`. The first call starts following; each call answers what was said since the last, waiting up to `wait` seconds for a first line. Call the app in between",
        inputs:
          takes.(
            %{
              minutes: %{type: "integer", minimum: 1, maximum: 60, description: "How long to follow: 10 if left out"},
              lines: %{
                type: "integer",
                minimum: 1,
                maximum: 5000,
                description: "The most lines to hear: 1000 if left out"
              },
              wait: %{
                type: "integer",
                minimum: 0,
                maximum: 25,
                description: "Seconds to wait for a line: 10 if left out"
              },
              stop: %{type: "boolean", description: "Stops following"}
            },
            []
          ),
        outputs: gives.(
          %{
            lines: %{type: "array", items: %{type: "string"}, description: "What was said since the last call"},
            ended: %{type: ["string", "null"], description: "Why it stopped following, once it has"},
            until: %{type: ["string", "null"], description: "When it stops following, in ISO 8601, while it follows"}
          },
          ["lines", "ended"]
        )
      },
      %{
        name: "trace",
        read_only: true,
        description:
          "Traces a function of an app with :recon_trace as your calls run it: what it was called with and what it returned or raised, for up to `calls` calls or `seconds`. Call the app while it runs. Recon's own limit stops a trace of a function everyone calls often",
        inputs:
          takes.(
            %{
              module: %{type: "string", description: "Its module, as the app wrote it: Hello or Hello.Counter"},
              function: %{type: "string", description: "Its function: all of the module's if left out"},
              arity: %{type: "integer", minimum: 0, maximum: 255},
              calls: %{type: "integer", minimum: 1, maximum: 100, description: "How many calls: 10 if left out"},
              seconds: %{type: "integer", minimum: 1, maximum: 60, description: "How long: 20 if left out"}
            },
            ["module"]
          ),
        outputs: gives.(
          %{
            lines: %{type: "array", items: %{type: "string"}, description: "Each call and what it returned or raised"},
            calls: %{type: "integer", description: "How many of your calls ran it"},
            ended: %{type: ["string", "null"], description: "Why the trace ended"}
          },
          ["lines", "calls", "ended"]
        )
      },
      %{
        name: "load",
        description:
          "Compiles One Core's own source and loads its modules on one named server only, as IEx's r/1 does, to try a change in one of its modules without a release. Only the network's owners. A restart, or `reset`, puts back the release's modules. Every load is logged to Telemetry",
        inputs: %{
          type: "object",
          properties: %{
            server: %{type: "string", description: "The server, by its machine's name or its key"},
            files: %{
              type: "object",
              additionalProperties: %{type: "string"},
              description:
                "The source files by their paths: each holds `defmodule OneCore…` modules, and not OneCore.Protocol"
            },
            protocol: %{
              type: "object",
              description:
                "The protocol range of the source you load, `core/protocol.json` of the checkout it's from: refused unless it's the range this server speaks",
              properties: %{oldest: %{type: "integer"}, newest: %{type: "integer"}},
              required: ["oldest", "newest"]
            }
          },
          required: ["server", "files", "protocol"]
        },
        outputs: %{
          type: "object",
          properties: %{
            server: %{type: "string", description: "The server it loaded on, by its machine's name or its key"},
            modules: %{type: "array", items: %{type: "string"}, description: "The modules now loaded from your source"},
            warnings: %{type: "array", items: %{type: "string"}, description: "What the compiler warned of"}
          },
          required: ["server", "modules", "warnings"]
        }
      },
      %{
        name: "reset",
        description:
          "Puts back the release's own version of every One Core module loaded from other source on one named server. Only the network's owners",
        inputs: %{
          type: "object",
          properties: %{server: %{type: "string", description: "The server, by its machine's name or its key"}},
          required: ["server"]
        },
        outputs: %{
          type: "object",
          properties: %{
            server: %{type: "string", description: "The server it reset, by its machine's name or its key"},
            modules: %{type: "array", items: %{type: "string"}, description: "The modules put back"}
          },
          required: ["server", "modules"]
        }
      }
    ]
  end

  @impl true
  def call(tool, inputs, %Call{} = call) when tool in ["load", "reset"] do
    owner!(call)
    pin!(call, inputs["server"], Apps.servers(), "server-debug")
    on = Servers.name(Server.key()) || Server.key()

    modules = if tool == "load", do: load!(inputs, call, on), else: reset(call, on)
    Map.put(modules, "server", on)
  end

  def call(tool, inputs, %Call{} = call) do
    target = target!(call, inputs)
    on!(call, inputs, target)

    request =
      inputs |> Map.drop(["app", "subject", "server"]) |> Map.merge(%{"op" => tool, "follower" => call.actor})

    result = probed(target, request, tool == "logs")
    looked = %{"app" => target.name, "server" => Servers.name(Server.key()) || Server.key(), "for" => target.whose}
    Map.merge(result, Map.put(looked, "build", target.version.code))
  end

  # The app `app` as whoever `subject` is finds it, if whoever asked may look into it.
  defp target!(%Call{actor: actor} = call, %{"app" => name} = inputs) do
    if actor == nil or User.link?(actor), do: raise(Call.Refused, "Only a person looks into an app")
    whose = inputs["subject"] || actor

    # Another person's calls are never looked at, whoever owns the network: what they were given is theirs.
    group = whose == "network" or String.starts_with?(whose, "groups/")

    if not (whose == actor or (group and Call.owns?(%{call | subject: whose}))),
      do: raise(Call.Refused, "You look only at your own calls, or a group's or the network's you own, and #{whose} isn't one")

    {at, version} =
      Enum.find_value(Apps.chain(whose), fn at ->
        with %Version{} = version <- Apps.versions([at])[name], do: {at, version}
      end) || raise Call.Refused, "#{whose} has no app named #{name}"

    if not editor?(actor, version.artifact),
      do: raise(Call.Refused, "You aren't an editor of #{name} (#{version.artifact}): only whoever may deploy it looks into it")

    %{name: name, at: at, version: version, whose: whose}
  end

  defp editor?(by, artifact) do
    String.starts_with?(artifact, by <> "/") or
      Hooks.validate("reach", %{"who" => by, "relation" => "editor", "artifact" => artifact}, {by, by}) == :ok
  end

  # The server to look on: the one asked for, or else this one if it runs the app, or else one that does. Another
  # runs this call instead, and it ends here with its answer.
  defp on!(call, inputs, %{name: name, at: at, version: version}) do
    servers = Apps.servers(version.trusted)

    case inputs["server"] do
      nil ->
        if not here?(version, at) do
          Call.forward_to(call, servers -- [Server.key()])
          raise "None of the servers that run #{name} answered"
        end

      wanted ->
        pin!(call, wanted, servers, name)
    end
  end

  # This call on the server `wanted`, one of `servers`: here, or else another runs it instead, and it ends here with
  # its answer.
  defp pin!(call, wanted, servers, name) do
    server =
      Enum.find(servers, &(&1 == wanted or Servers.name(&1) == wanted)) ||
        raise Call.Refused, "#{wanted} isn't a server that runs #{name}. These are: " <>
                Enum.map_join(servers, ", ", &(Servers.name(&1) || &1))

    if server != Server.key() do
      Call.forward_to(call, server)
      raise "#{wanted} didn't answer"
    end
  end

  defp here?(%Version{trusted: false}, at), do: Servers.here?(at)
  defp here?(version, _at), do: not Version.described?(version)

  # What the app's VM answered: the server's own, or an untrusted app's sandbox's, where only a running one is
  # asked, but by a follow, which keeps it running.
  defp probed(%{version: %Version{trusted: false}} = target, request, start) do
    request = %{
      "source" => Probe.source(),
      "request" => request,
      "scope" => %{"subject" => target.whose, "own" => target.at == target.whose}
    }

    case Apps.run([target.at], target.name, &Sandbox.debug(&1, &2, target.name, request, start)) do
      {:error, why} -> raise why
      result -> result
    end
  end

  defp probed(%{version: version} = target, request, _start) do
    app = version.app

    if function_exported?(app, :sensitive, 0) and app.sensitive(),
      do:
        raise(Call.Refused, "#{target.name} is sensitive: what it's given and keeps are secrets, so nothing looks into it as it runs")

    artifact = version.artifact
    # The app's own processes are shown where everyone it's deployed for here is whoever `subject` is.
    own? = Enum.all?(Apps.running_for(artifact), &(&1 == target.whose))

    label = fn pid ->
      case Apps.Process.which(pid) do
        {^artifact, module, _version} -> module
        _ -> nil
      end
    end

    Probe.run(request, %{
      subject: target.whose,
      app_artifact: artifact,
      own: if(own?, do: &(label.(&1) != nil)),
      label: label,
      module: &(Version.module(version, &1) || raise(Call.Refused, "#{target.name} has no module #{&1}: a trace names one as the app wrote it, such as `Backups.Run`, and One Core's own modules (`OneCore.…`) can't be traced")),
      calls: {OneCore.Apps.Calls, :running, [%{app_artifact: artifact, subject: target.whose}, :_]},
      name: &Version.own_names(&1, version)
    })
  end

  ## load and reset

  @an_app ~r/^OneCore\.Apps\.V[0-9a-f]{64}(\.|$)/

  # One Core's code is the network's, not an app's: whoever owns the network loads it, and nobody else.
  defp owner!(%Call{actor: actor} = call) do
    if actor == nil or User.link?(actor), do: raise(Call.Refused, "Only a person loads One Core's code")

    if not Call.owns?(%{call | subject: "network"}),
      do: raise(Call.Refused, "Only the network's owners load One Core's code on a server")
  end

  # Compiles `files` and loads what they define in this VM, in place of the release's modules. It refuses, before
  # anything is loaded:
  #
  # - source built for another protocol (`OneCore.Protocol`) than this server speaks. A change to what crosses the wire
  #   raises `newest` (`core/protocol.json`), so source whose range differs is one the others' messages to this
  #   server, and its to them, wouldn't match. A source file can't say more of what it does to the wire than that.
  # - `OneCore.Protocol` itself, which holds the range this server says it speaks to every other part.
  # - a file that's anything but `defmodule OneCore…`, or that defines an app's module, which are `OneCore.Apps.V` and
  #   the hash of the version (`OneCore.Apps.LoadedVersion`): nothing else of this VM is replaced.
  #
  # A file that doesn't compile stops it, with the modules before it already loaded: `reset` puts them back.
  defp load!(%{"files" => files, "protocol" => protocol}, %Call{actor: actor}, on) do
    range = OneCore.Protocol.range()

    if OneCore.Protocol.of(protocol) != range,
      do:
        raise(
          Call.Refused,
          "That source is for protocol #{OneCore.Protocol.name(OneCore.Protocol.of(protocol))} and #{on} speaks " <>
            "#{OneCore.Protocol.name(range)}, so what it sends and answers wouldn't be what the others expect"
        )

    for {path, source} <- files, form <- forms!(path, source) do
      case form do
        {:defmodule, _, [{:__aliases__, _, [:OneCore, :Protocol]}, _]} ->
          raise Call.Refused, "#{path} defines OneCore.Protocol, which holds the protocol this server speaks to the others: it stays as released"

        {:defmodule, _, [{:__aliases__, _, [:OneCore | _] = parts}, _]} ->
          if inspect(Module.concat(parts)) =~ @an_app,
            do: raise(Call.Refused, "#{path} defines an app's module (#{Enum.join(parts, ".")}), which isn't One Core's")

        _ ->
          raise Call.Refused, "#{path} holds more than `defmodule OneCore…`: only One Core's own modules are loaded"
      end
    end

    {compiled, diagnostics} =
      Code.with_diagnostics(fn ->
        try do
          Enum.flat_map(files, fn {path, source} -> Code.compile_string(source, path) end)
        rescue
          error -> {:error, error}
        end
      end)

    modules = for {module, _binary} <- List.wrap(compiled), is_atom(module), do: inspect(module)

    if modules != [],
      do: Logger.warning("#{actor} loaded #{Enum.join(modules, ", ")} on #{on} from #{files |> Map.keys() |> Enum.join(", ")}")

    case compiled do
      {:error, error} ->
        raise Call.Refused,
              "#{Exception.message(error)}. " <>
                if(modules == [], do: "Nothing was loaded.", else: "Loaded before it: #{Enum.join(modules, ", ")}")

      _ ->
        warnings = for %{severity: :warning, message: message} <- diagnostics, not redefined?(message), do: message
        %{"modules" => modules, "warnings" => warnings}
    end
  end

  defp redefined?(message), do: String.starts_with?(message, "redefining module")

  defp forms!(path, source) do
    case Code.string_to_quoted!(source, file: path) do
      {:__block__, _, forms} -> forms
      form -> [form]
    end
  end

  # Every module of the release whose loaded code isn't the release's: loaded again from the release's own beam file.
  # A module the release hasn't, which `load` added, stays loaded, as a restart ends: nothing calls it once the modules
  # that did are put back.
  defp reset(%Call{actor: actor}, on) do
    put_back =
      for {module, _} <- :code.all_loaded(),
          beam = beam(module),
          File.exists?(beam),
          module.module_info(:md5) != md5(beam) do
        :code.purge(module)
        {:module, ^module} = :code.load_binary(module, String.to_charlist(beam), File.read!(beam))
        inspect(module)
      end

    Logger.warning("#{actor} reset #{Enum.join(put_back, ", ")} on #{on}")
    %{"modules" => put_back}
  end

  # Where the release has the beam file of `module`, as it was built.
  defp beam(module), do: Path.join(Application.app_dir(:one_core, "ebin"), Atom.to_string(module) <> ".beam")

  defp md5(beam) do
    {:ok, {_, md5}} = :beam_lib.md5(String.to_charlist(beam))
    md5
  end
end
