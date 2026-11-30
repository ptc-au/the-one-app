# A task's claims, in every order: `elixir apps/board/server/checks/claims.exs`.
#
# Two agents claim one task and complete it, while a server's clock passes the first one's lease, as a clock running
# fast does: no doc bounds how far one runs from another, so a lease may lapse at any step. It runs the real `Board`
# over the explorer's SQLite stand-in for its database (`tooling/explore`). After each order, at most one
# agent completed it, and an agent's completion was refused only where another had claimed it since: the claim's
# number (`epoch`) decides, as a fencing token does, never a clock.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}, {:ex_json_schema, "~> 0.11"}])

# What Board asks of One Core, as a network of one person with Board answers it.
defmodule OneCore.Call do
  defstruct [:actor, :subject, :app]
  def app(_call, "database"), do: Database
  def app(_call, "notifications"), do: Notifications
  def changed(_call), do: :ok
end

defmodule OneCore.Call.Refused do
  defexception [:message]
end

defmodule Database do
  def transaction(_call, schema, fun), do: Explore.Database.transaction(nil, schema, fun)
  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)
  def timer(_call_or_db, _tool, _inputs, _at, _every \\ nil), do: :ok
end

defmodule OneCore.Events do
  def emit(_call, _event, _data), do: :ok
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(apps/board/server/board/store.ex apps/board/server/board.ex),
      do: Code.require_file(file, root)
end)

call = struct(OneCore.Call, actor: "users/alice", subject: "users/alice", app: "board")
rows = &Explore.Database.query(nil, &1, &2)

world = fn ->
  Explore.Database.start()
  %{id: id} = Board.call("task_create", %{"channel" => "work", "body" => "Do it", "profile" => "owner"}, call)
  :ets.insert(Explore.Database, {:task, id})
end

task = fn -> :ets.lookup_element(Explore.Database, :task, 2) end

# An agent claims the task, and completes it if that's given to it.
agent = fn profile ->
  fn _world ->
    case Board.call("task_claim", %{"id" => task.(), "profile" => profile}, call) do
      %{epoch: epoch, token: token} ->
        Board.call("task_complete", %{"id" => task.(), "result" => profile, "epoch" => epoch, "token" => token, "profile" => profile}, call)

      refused ->
        refused
    end
  end
end

# A server's clock passes the lease: one step, as any clock may at any moment. Then the database's timer has Board
# write that it ran out, as it does once it's due.
clock = fn _world ->
  Explore.step("clock passes the lease", {:write, {Explore.Database}})
  rows.("update tasks set lease_until = 0 where lease_until is not null", [])
  Board.call("tick_schedules", %{}, call)
end

Explore.main([
  %{
    name: "two agents claim and complete one task as a clock passes the first's lease",
    world: world,
    requests: %{a: agent.("a"), b: agent.("b"), clock: clock},
    crashes: 1,
    loses: 1,
    always: fn run ->
      completed = for {who, %{state: "completed"}} <- run.results, do: who
      [%{"claim_epoch" => epoch}] = rows.("select claim_epoch from tasks", [])

      refused =
        for {who, {:raised, "claim_lost" <> _ = why}} <- run.results, do: {who, why}

      cond do
        length(completed) > 1 -> "both agents completed it"
        # Each claim takes the next epoch: an agent refused where no other claimed after it lost its work to a clock.
        refused != [] and epoch < 2 -> "#{inspect(refused)}, though no other agent claimed it"
        true -> nil
      end
    end
  }
])
