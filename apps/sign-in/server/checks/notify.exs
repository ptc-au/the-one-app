# A scheduled job run by two servers at once tells nobody twice: `elixir apps/sign-in/server/checks/notify.exs`.
# A database's lease holder makes its app's scheduled calls, and a server that took the lease from one it couldn't
# reach makes a call again that the first hadn't marked as made, while the first may still be making it. So two
# servers run Sign-in's `notify` at once, in every interleaving the bucket could take their calls (`tooling/explore`),
# and each owner must hear of a waiting device once.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])

# What Sign-in asks of One Core beyond the bucket: its edge says which devices wait, the network's owner is alice,
# and each notice sent is one step, as it's sent across the network.
defmodule OneCore.Call do
  defstruct [:own, :installed, :folder, :server, :subject, :actor, :app]

  def tool(_call, "notifications", "send", inputs) do
    Explore.step("send to #{inputs["to"]}")
    :ets.update_counter(:sent, inputs["to"], 1, {inputs["to"], 0})
    %{}
  end
end

defmodule OneCore.Edge do
  def ask!(_request, "/sign-in/ask"), do: %{status: 200, body: %{"waiting" => [%{"device" => "d1", "name" => "Bob's phone", "code" => "WDJB-MJHT"}]}}
end

defmodule OneCore.Hooks do
  def validate("reach", %{"who" => who}, _principal), do: if(who == "users/alice", do: :ok, else: {:error, "not an owner"})
  def observe(_hook, _about, _principal), do: :ok
end

Code.with_diagnostics([log: false], fn ->
  for file <-
        ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/artifact.ex
           apps/sign-in/server/sign_in.ex),
      do: Code.require_file(file, root)
end)

Application.put_env(:one_core, :address, "https://example.test")
call = struct(OneCore.Call, subject: "network", own: struct(OneCore.Artifact, prefix: "network/own/sign-in/"))
notify = fn _world -> SignIn.call("notify", %{}, call) end

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Bucket.put("network/own/sign-in/people/alice", "{}")
  if :ets.whereis(:sent) != :undefined, do: :ets.delete(:sent)
  :ets.new(:sent, [:named_table, :public])
end

Explore.main([
  %{
    name: "two servers run notify at once, and Bob's phone waits, and the internet loses one request",
    world: world,
    requests: %{s1: notify, s2: notify},
    crashes: 1,
    loses: 1,
    always: fn run ->
      told = with [{_, n}] <- :ets.lookup(:sent, "users/alice"), do: n, else: (_ -> 0)
      done = Enum.all?(run.results, &match?({_, {:ok, _}}, &1))

      cond do
        told > 1 -> "alice was told #{told} times that Bob's phone is waiting"
        done and told == 0 -> "alice was never told Bob's phone is waiting"
        true -> nil
      end
    end
  }
])
