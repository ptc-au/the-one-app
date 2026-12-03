# A hook and a tool call passing their call on to the server holding their database's lease, as it restarts, in every
# interleaving: `elixir core/server/checks/hooks.exs`.
#
# h2 runs a hook of an app, in the process `OneCore.Hooks.within/3` runs it in, and a tool call of it, and a task the
# tool started that goes on after it, as Claims' Drive sync does. h1 holds the app's database's lease, and stops and
# comes back at any step; h3 is up. Each asks h1 to run its call, as `Database.taken_over` does, and where h1 didn't,
# passes it to the servers that are up, as one that takes no lease does (h2 is starting, or its Mac sleeps): the real
# `OneCore.Call` and `OneCore.Hooks`, with the internet losing an ask. After each interleaving, the hook and the tool were
# answered by another server or by none; neither was refused for the process it ran in; and the task, which nobody
# waits for, was refused nothing and never had another server run the call: it takes the lease and runs here.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}])

# What `OneCore.Call` and `OneCore.Hooks` ask of the rest of One Core, as a network of h1, h2 and h3 answers it.
defmodule OneCore.Server do
  def key, do: "h2"
  def error_message(_why, server), do: "#{server} isn't answering"

  # A server asked across the internet answers if it's up, and the internet may lose the ask or its answer.
  def request(server, "hooks/call", _params, _opts \\ []) do
    case Explore.ask("asks #{server}", {:read, server}, fn -> :ets.lookup_element(:servers, server, 2) end) do
      {:ok, :up} -> {:ok, "#{server} ran it"}
      _ -> :unreachable
    end
  end
end

defmodule OneCore.Servers do
  def back(_servers), do: nil
  def unanswered, do: "The server that runs this isn't answering right now."
end

defmodule OneCore.Writes do
  def passing(_server), do: :ok
  def kept, do: :ok
  def awaited, do: 30_000
end

defmodule OneCore.Call.State do
  def current, do: nil
  def id, do: nil
  def follow(_id), do: :ok
  def client, do: nil
  def session, do: %{}
  # Nobody waits on it with a deadline of their own, as on a scheduled job.
  def until, do: nil
end

defmodule OneCore.Artifact, do: defstruct([:prefix, :reached])
# Each app runs on the version it was loaded at, which a call passed on says (`OneCore.Call`): none, here.
defmodule OneCore.Apps, do: def(number(_artifact), do: nil)
defmodule OpenTelemetry.Ctx, do: (def get_current, do: nil; def attach(_ctx), do: :ok)
defmodule OpenTelemetry, do: def(status(_code, _message), do: nil)
defmodule OpenTelemetry.Span, do: (def set_status(_span, _status), do: :ok; def end_span(_span), do: :ok)

defmodule OpenTelemetry.Tracer do
  def current_span_ctx, do: nil
  def start_span(_name, _options), do: nil
  def set_current_span(_span), do: nil
end

defmodule OpenTelemetryAPIExperimental.Counter, do: defmacro(add(_name, _amount, _attributes), do: :ok)

Explore.require(root, ~w(core/server/lib/one_core/asks.ex core/server/lib/one_core/call/deadline.ex core/server/lib/one_core/call.ex core/server/lib/one_core/hooks.ex))
alias OneCore.{Call, Hooks}

world = fn ->
  if :ets.whereis(:servers) != :undefined, do: :ets.delete(:servers)
  :ets.new(:servers, [:named_table, :public])
  :ets.insert(:servers, [{"h1", :up}, {"h3", :up}, {:task, nil}])
  if :ets.whereis(OneCore.Asks) != :undefined, do: :ets.delete(OneCore.Asks)
  OneCore.Asks.table()
  unless Process.whereis(OneCore.Asks), do: Task.Supervisor.start_link(name: OneCore.Asks) |> elem(1) |> Process.unlink()
end

# A call of the app made where its request is, as `OneCore.Apps.Calls` makes one.
call = fn ->
  struct!(Call, own: nil, installed: "network", folder: nil, server: "h2", subject: "users/alice", actor: "users/alice", app: "permissions",
        app_artifact: "permissions", request: {"hooks/call", %{}}, loaded: %{}, forwarded: false, pid: self())
end

# What `Database.taken_over` does with a call whose lease h1 holds, here where this server takes no lease (`:not_up`):
# h1 runs it, or, where it didn't or couldn't be asked from this process (`:forwarding_loop`), it's passed to the
# servers that are up, or nobody could run it. A call another server ran ends with a throw.
passed = fn call ->
  Call.forward_to(call, "h1", 4_000)
  Call.forward(call, ["h1", "h3"])
  :unreachable
end

answered = fn run ->
  try do
    run.()
  catch
    :throw, {Call, {:forwarded, answer}} -> {:answered, answer}
  end
end

{interleavings, violated} =
  Explore.explore(%{
    name: "a hook and a tool call pass their call on as the holder restarts",
    world: fn -> world.() end,
    requests: %{
      h1: fn _ ->
        Explore.step("h1 stops", {:write, "h1"})
        :ets.insert(:servers, {"h1", :down})
        Explore.step("h1 is back", {:write, "h1"})
        :ets.insert(:servers, {"h1", :up})
      end,
      hook: fn _ -> answered.(fn -> Hooks.within(call.(), "reach", passed) end) end,
      tool: fn _ ->
        call = call.()
        Task.start(fn ->
          ran = try do: answered.(fn -> passed.(call) end), rescue: (error -> {:raised, Exception.message(error)})
          :ets.insert(:servers, {:task, ran})
        end)

        answered.(fn -> passed.(call) end)
      end
    },
    crashes: 1,
    loses: 1,
    waits: [Call],
    always: fn run ->
      task = :ets.lookup_element(:servers, :task, 2)

      cond do
        match?({:raised, _}, run.results.hook) -> "the hook was refused: #{elem(run.results.hook, 1)}"
        match?({:raised, _}, run.results.tool) -> "the tool call was refused: #{elem(run.results.tool, 1)}"
        match?({:raised, _}, task) -> "the task the tool started was refused: #{elem(task, 1)}"
        match?({:answered, _}, task) -> "the task the tool started had #{elem(task, 1)} as well"
        true -> nil
      end
    end
  })

IO.puts(
  "#{if violated == %{}, do: "ok    ", else: "BROKEN"} a hook and a tool call pass their call on as the holder restarts: " <>
    "#{interleavings} interleavings"
)
for {invariant, run} <- violated do
  IO.puts("  #{invariant}\n  counterexample:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")
end
System.halt(if violated == %{}, do: 0, else: 1)
