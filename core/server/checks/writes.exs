# A write passed from one server to another that doesn't run it after all, in every interleaving:
# `elixir core/server/checks/writes.exs`.
#
# A client asks h2 a write with an idempotency key, as `one` asks `vault_request`. h2 passes it to h1, before it claims
# the key (an app's call passed to the server that takes it, `OneCore.Apps.Calls`) or after (a call passed on as its
# tool runs, to the server that opens a Vault or holds a database's lease), as `OneCore.Call` passes one. h1 claims
# the key and either runs it or would only pass it on again (`:forwarding_loop`), as a server that's starting or can't
# open what it needs does; and h2 hears h1's answer, or gives up on it first, as it does on one that's late. The bucket
# may lose one ask a run, or its answer, or hold it up till later, or do it twice (`loses`). It runs the real
# `OneCore.Writes` over One Core's own `Bucket` and the model checker's bucket (`tooling/explore`). Of every run:
# - the client is answered by the write having run, never by h1's saying it would pass it on (`not refused`): on
#   2 Dec, `vault_request` answered "This server would pass vault_request on in turn", kept as the write's answer by
#   h1 and handed back by h2;
# - it ran once, wherever (`once`);
# - what it answered is kept under its key, so the client asking again is answered that (`kept`);
# - the client is never told the bucket didn't say whether it wrote the claim (`decided`): a claim's write sent again
#   that finds a claim is decided by what that claim says.
# The code before and each mutant must be killed, or this check can't tell.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])

# What `OneCore.Writes` asks of the rest of One Core, as h1 and h2 answer it: each process is the server it runs on and
# the request it runs (`OneCore.Call.State`).
defmodule OneCore.Server do
  def key, do: Process.get(:server)
end

defmodule OneCore.Servers do
  def name(_key), do: nil
end

defmodule OneCore.Call.State do
  def current, do: {1, %{write: Process.get(:write)}}
end

defmodule OneCore.Cache do
  def fetch(_module, _key, _fetch), do: true
end

# What a write answered is sealed to the device that asked; here, as it is.
defmodule OneCore.Iroh do
  def seal(_to, _x_wing, _about, data), do: {:ok, data}
end

Explore.require(
  root,
  ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
     core/server/lib/one_core/writes.ex)
)

alias OneCore.Writes

writes = Path.join(root, "core/server/lib/one_core/writes.ex")
source = File.read!(writes)
Code.put_compiler_option(:ignore_module_conflict, true)

# `OneCore.Writes` with `from` replaced by `to` in its code, which must be there.
mutant = fn from, to ->
  if not String.contains?(source, from), do: raise("#{inspect(from)} isn't in writes.ex any more")
  String.replace(source, from, to)
end

key = "#{DateTime.to_unix(~U[2026-01-01 00:00:00Z], :millisecond)}-abcdefghijklmnop"
path = "users/andre/writes/#{key}"
tool = %{name: "request"}
inputs = %{"title" => "GreptimeDB bucket"}
asked = {"users/andre", "users/andre"}
write = fn server, claim -> %{key: key, subject: "users/andre", here: true, asked: [], resent: false, from: server, to: "phone", x_wing: nil, claim: claim} end

# The code of `OneCore.Writes`: as it is, the code before, and mutants.
rules = [
  {"as now", source, false},
  # ab3bbdbbd: a claim let go was removed, which a removal sent again could do after the next request claimed it, and
  # a claim's write sent again that found another's raised `Bucket.Ambiguous`. It waited for a claim by the clock,
  # which stands still here, so it waits as many looks as the code as it is does.
  {"before: a claim let go is removed, and one sent again that finds another's raises",
   elem(System.cmd("git", ["-C", root, "show", "ab3bbdbbd:core/server/lib/one_core/writes.ex"]), 0)
   |> String.replace("until \\\\ System.monotonic_time(:millisecond) + @awaited", "until \\\\ 17")
   |> String.replace("System.monotonic_time(:millisecond) < until", "until > 0")
   |> String.replace("awaited(path, mine, until)", "awaited(path, mine, until - 1)"), true},
  {"before: h1 keeps its refusal as the write's answer",
   mutant.("def answered(write, {:error, :forwarding_loop, _why}), do: let_go(write)",
     "def answered(write, {:error, :forwarding_loop, _why} = refused), do: keep(write, refused)"), true},
  {"mutant: h1 releases a claim it took over, rather than give it back",
   mutant.(~s[%{"from" => %{"server" => server, "claim" => theirs}} -> {:replace, %{Map.delete(record, "from") | "server" => server, "claim" => theirs}}], ""), true},
  {"mutant: a claim's write sent again that finds another's raises",
   mutant.("    Bucket.Ambiguous -> :exists\n", "    e in Bucket.Ambiguous -> reraise(e, __STACKTRACE__)\n"), true},
  {"mutant: a claim let go is removed, as it was before",
   source
   |> String.replace(":changed <- replaced(path, record, tag),", ":changed <- if(record[\"status\"] == \"released\", do: Bucket.remove(path) && :ok, else: replaced(path, record, tag)),")
   |> String.replace(~s[      %{"status" => "released"} -> :ok\n], ~s[      %{"status" => "released"} -> :ok\n      :absent when mine != nil -> :ok\n]), true}
]

# A write that ran is noted, and what it answered kept (`Writes.answered/2` does that in the background).
ran = fn by, write ->
  :ets.update_counter(:writes, :ran, 1)
  Writes.keep(write, {:ok, %{"ran" => by}})
  {:ran, by}
end

# A write's claim taken, and then run, as `OneCore.Apps.Calls` runs a tool: `{:done, _}` and `{:not_run, _}` answer it.
claimed = fn by, write ->
  case Writes.claim(tool, "vault_request", inputs, asked) do
    :run -> ran.(by, write)
    other -> other
  end
end

# What the client is answered by `answer`: the write having run, or what was kept of it.
answered = fn
  {:ran, _by} -> :ran
  {:done, %{_meta: %{sealed: sealed}}} -> JSON.decode!(Base.decode64!(sealed))
  other -> other
end

check = fn {label, code, killed?}, h1_runs, claims_first ->
  Code.compile_string(code, writes)

  # h1 runs what h2 asks it, as the server it's passed to does, and answers.
  h1 = fn ->
    Process.put(:server, "h1")
    Process.put(:write, write.("h2", "h1's"))

    case Writes.claim(tool, "vault_request", inputs, asked) do
      :run when h1_runs ->
        ran.("h1", Process.get(:write))

      :run ->
        Writes.answered(Process.get(:write), {:error, :forwarding_loop, "This server would pass vault_request on in turn"})
        :forwarding_loop

      other ->
        other
    end
  end

  # h2 asks h1 and hears its answer, the two one after the other in the request.
  h2 = fn _world ->
    Process.put(:server, "h2")
    Process.put(:write, write.(nil, "h2's"))
    if claims_first, do: :run = Writes.claim(tool, "vault_request", inputs, asked)
    Writes.passing("h1")
    heard = h1.()
    Process.put(:server, "h2")
    Process.put(:write, write.(nil, "h2's"))

    case heard do
      {:ran, _} = it ->
        it

      _didnt ->
        case Writes.kept() do
          :ok -> if(claims_first, do: ran.("h2", Process.get(:write)), else: claimed.("h2", Process.get(:write)))
          other -> other
        end
    end
  end

  world = fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    if :ets.whereis(:writes) != :undefined, do: :ets.delete(:writes)
    :ets.new(:writes, [:named_table, :public])
    :ets.insert(:writes, {:ran, 0})
  end

  {interleavings, violated} =
    Explore.explore(%{
      name: label,
      world: world,
      requests: %{h2: h2},
      loses: 1,
      always: fn run ->
        times = :ets.lookup_element(:writes, :ran, 2)
        record = with data when is_binary(data) <- Explore.Bucket.get(path), do: JSON.decode!(data)
        answer = with {:ok, answer} <- run.results.h2, do: answered.(answer)

        cond do
          match?(%{"error" => %{"message" => "This server would pass" <> _}}, answer) -> "not refused: the client was told h1 would pass it on"
          times > 1 -> "once: it ran #{times} times"
          match?({:raised, "The bucket didn't say whether" <> _}, run.results.h2) -> "decided: #{elem(run.results.h2, 1)}"
          answer != :ran and not match?(%{"result" => %{"ran" => _}}, answer) -> "answered: the client was answered #{inspect(answer)}, not that it ran"
          times != 1 -> "once: it ran #{times} times, and the client was answered that it ran"
          not match?(%{"status" => "done", "sealed" => _}, record) -> "kept: what it answered isn't kept under its key (#{inspect(record)})"
          true -> nil
        end
      end
    })

  ok = violated == %{}
  how = "h1 #{if h1_runs, do: "runs it", else: "would pass it on"}, h2 claims #{if claims_first, do: "first", else: "after"}"

  cond do
    killed? and not ok -> IO.puts("killed #{label} (#{how}): #{Enum.join(Map.keys(violated), "; ")}")
    killed? -> IO.puts("ok     #{label} (#{how}): #{interleavings} interleavings, not told from the code as it is in this scenario")
    ok -> IO.puts("ok     #{label} (#{how}): #{interleavings} interleavings")
    true -> nil
  end

  for {invariant, run} <- violated, not killed?,
      do: IO.puts("BROKEN #{label} (#{how}): #{invariant}\n  counterexample:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")

  {ok, killed?}
end

results = for rule <- rules, h1_runs <- [true, false], claims_first <- [false, true], do: {rule, h1_runs, check.(rule, h1_runs, claims_first)}

# The code as it is passes every scenario, and the code before and each mutant fail at least one.
broken = Enum.any?(results, fn {_rule, _h1, {ok, killed?}} -> not killed? and not ok end)

survivors =
  for {{label, _rule, true}, _, _} <- results, Enum.all?(results, fn {{l, _, _}, _, {ok, _}} -> l != label or ok end), uniq: true, do: label

for label <- survivors, do: IO.puts("SURVIVED #{label}: no scenario tells it from the code as it is")
System.halt(if broken or survivors != [], do: 1, else: 0)
