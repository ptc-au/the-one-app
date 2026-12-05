# What the Vault's checks share: the Vault's own code, run for real, over fakes for what it asks of One Core
# (`Call`, the apps it calls, the encryption of its database), the model checker's bucket and SQLite database, and a
# fake outside service whose token address answers as `assumptions.exs` says it may.
#
#     Code.require_file("world.exs", __DIR__)
#
# A database transaction is as `Database.transaction/4` says (`database-transaction`, `assumptions.exs`): its function
# runs on a copy of the database as it was, and what it wrote is kept only if nobody wrote since, or else it runs again.
# One that only reads is answered from the copy. That's more than a server holding the lease does (it runs one at a
# time), and no more than the docs state: of two servers that think they hold it, one writes.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
                 core/server/lib/one_core/artifact.ex core/server/lib/one_core/json.ex apps/database/server/database/timers.ex),
      do: Code.require_file(file, root)
end)

# Where the environment has servers (`Servers.start/1`), a call is run as `OneCore.Call` guarantees: one passed on to another
# server runs there whole, and one passed on already isn't passed on again, but answers that it would (a forwarding
# loop). Each call is a function of the server it runs on and how it reached it, which `run/2` runs and `forward/2`
# runs again elsewhere.
defmodule OneCore.Call do
  defstruct [:actor, :subject, :caller, :own, :folder, :app, :app_artifact, :server, :forwarded, :for]
  def app(_call, "database"), do: Database
  def app(_call, "encryption"), do: Encryption
  def app(_call, "notifications"), do: Notifications
  def make(call, name), do: %OneCore.Artifact{prefix: "#{call.subject}/made/vault/#{name}/"}
  def reach(_call, artifact, _as), do: %OneCore.Artifact{prefix: artifact <> "/"}
  def changed(_call), do: :ok
  def client(_call), do: nil

  @doc "Runs a call, `fun` of the server it runs on and how it reached it, on `server`, as asked there: its answer."
  def run(server, fun) do
    Process.put(:calls, [fun | Process.get(:calls, [])])

    try do
      on(server, fn -> fun.(server, false) end)
    catch
      :throw, {__MODULE__, {:forwarded, result}} -> result
    after
      Process.put(:calls, tl(Process.get(:calls)))
    end
  end

  # The Google app's own tool the Vault calls for a sign-in with the network's client (`google-account_oauth_client`):
  # a call of the app's, which has the client in its server's environment and so runs only on one of the
  # network's servers (`OneCore.Placement`), where its answer reaches the Vault as JSON.
  def tool(call, "google", tool, inputs) when tool == "oauth_client" do
    as = %{call | caller: call.app_artifact, own: nil}

    result =
      run(call.server, fn server, forwarded ->
        call = %{as | server: server, forwarded: forwarded}
        env = Servers.opens("network")

        if env != nil and server not in env do
          :no_response = forward(call, env)
          raise "None of the servers with the network's client answered."
        end

        GoogleAccount.call(tool, inputs)
      end)

    JSON.decode!(JSON.encode!(result))
  end

  # The server asked believes who asked only of a server acting for them, and of one asking as nobody (`actor` nil)
  # only where it acts for the call's subject itself (`OneCore.Mcp.Principal`); and which app asked only of one acting
  # for the call's subject (`OneCore.Mcp`'s `caller/4`).
  def forward(%{forwarded: false} = call, servers) when is_list(servers) do
    acts_for = Servers.opens(OneCore.User.owner(call.actor || call.subject))
    if acts_for != nil and call.server not in acts_for, do: raise("Only a server acting for #{call.actor || call.subject} says it asks for them")
    for server <- servers -- [call.server] do
      result = again(call, server, :to)
      if result != :forwarding_loop, do: throw({__MODULE__, {:forwarded, result}})
    end

    :no_response
  end

  def forward(_call, servers) when is_list(servers), do: throw({__MODULE__, :forwarding_loop})

  def forward_to(%{forwarded: true}, _server), do: throw({__MODULE__, :forwarding_loop})

  def forward_to(call, server) do
    result = again(call, server, true)
    if result == :forwarding_loop, do: :forwarding_loop, else: throw({__MODULE__, {:forwarded, result}})
  end

  defp again(call, server, forwarded) do
    Explore.step("passed on to #{server}")
    believed = Process.put(:believed, call.server in (Servers.opens(OneCore.User.owner(call.subject)) || [call.server]))

    try do
      on(server, fn -> hd(Process.get(:calls)).(server, forwarded) end)
    after
      Process.put(:believed, believed)
    end
  catch
    :throw, {__MODULE__, :forwarding_loop} -> :forwarding_loop
    :throw, {__MODULE__, {:forwarded, result}} -> result
  end

  # The server running what's run now, which a request to the service is sent from.
  defp on(server, fun) do
    was = Process.put(:server, server)

    try do
      fun.()
    after
      Process.put(:server, was)
    end
  end
end

# Which servers open whose Vault, and which holds whose database's lease (`OneCore.Placement`). With none, every
# server opens everything and runs every transaction.
defmodule Servers do
  def start(opens, leases), do: :ets.insert(Explore.Database, {:servers, opens, leases})

  def all do
    case :ets.lookup(Explore.Database, :servers) do
      [{:servers, opens, _leases}] -> Map.keys(opens)
      [] -> []
    end
  end

  def opens(owner) do
    case :ets.lookup(Explore.Database, :servers) do
      [{:servers, opens, _leases}] -> for {server, owners} <- opens, owner in owners, do: server
      [] -> nil
    end
  end

  def lease(owner) do
    case :ets.lookup(Explore.Database, :servers) do
      [{:servers, _opens, leases}] -> leases[owner]
      [] -> nil
    end
  end
end

# What's encrypted opens only on a server that holds its keys, which here are those that act for whose it is. Any other
# is refused the keys by the presigner, as `Encryption.encrypted/2`'s first read of them is (its `Keys`): on 1 Dec PTC's
# `workspace` was, opening the network's Vault for Andre's request ("You aren't on its list of servers").
defmodule Encryption do
  # Every server of the network opens what's encrypted, as the real one's keys go to each (`should/0`).
  def encrypted(call, artifact) do
    servers = Servers.all()

    if servers == [] or call.server in servers,
      do: artifact,
      else: raise("The presigner refused: you aren't on its list of servers, to read #{artifact.prefix}'s keys")
  end

  # Every server of the network, as the real one says (`OneCore.Apps.servers/0`).
  def should, do: Servers.all()
end

defmodule Notifications do
  # How many times each notification was sent, for an invariant to look at.
  def send(_call, body), do: :ets.update_counter(Explore.Database, {:notified, body["title"]}, 1, {{:notified, body["title"]}, 0}) && :ok

  def sent(title), do: :ets.lookup(Explore.Database, {:notified, title}) |> Enum.map(&elem(&1, 1)) |> Enum.sum()
end

defmodule OneCore.Server do
  def home, do: "/home"
end

defmodule OneCore.User do
  def owner?(_owner), do: true
  def link(link), do: link
  def owner("network" <> _), do: "network"
  def owner(name), do: name |> String.split("/") |> Enum.take(2) |> Enum.join("/")
end

# The network's relay, asked whether a server answers its ping: a request stands for a server, which answers while
# that request runs (`World.serve/1`), and not once a crash stopped it.
defmodule OneCore.Servers do
  def answers?(key, _within) do
    Explore.step("asks the relay whether #{key} answers", {:read, {:server, key}})

    case :ets.lookup(Explore.Database, {:serving, key}) do
      [{_, pid}] -> Process.alive?(pid)
      [] -> false
    end
  end
end

defmodule OneCore.Apps do
  def running(_subject), do: %{}
  def covering(subject), do: Servers.opens(subject) || []
end

defmodule OneCore.Apps.Calls do
  def call(_app, _tool, _inputs, _principal), do: {:ok, %{}}
end

defmodule OneCore.Hooks do
  def collect(_hook, _about, _principal), do: {:ok, %{}, []}
  def observe(_name, _about, _principal), do: :ok
end

# The database as the model checker has it (`Explore.Database`), with each transaction as above, and timers as
# `Database.Timers`.
defmodule Database do
  def transaction(call, schema, fun, options \\ [])

  # One asked of a server that doesn't hold its lease is passed to the one that does, once, as a call passed here
  # already is (`Database.transaction/3`): the one holding it runs it, and where it can't, nor can this one.
  def transaction(%OneCore.Call{own: own, server: server} = call, schema, fun, options) when own != nil and server != nil do
    holder = Servers.lease(OneCore.User.owner(own.prefix))

    if holder in [nil, server] do
      transaction(nil, schema, fun, options)
    else
      :forwarding_loop = OneCore.Call.forward_to(call, holder)
      if call.forwarded, do: throw({OneCore.Call, :forwarding_loop}), else: raise("Vault isn't answering right now.")
    end
  end

  def transaction(_call, schema, fun, _options) do
    Explore.step("transaction begins", {:read, {Explore.Database}})
    was = Explore.Database.snapshot()
    {:ok, copy} = Exqlite.Sqlite3.open(":memory:")
    :ok = Exqlite.Sqlite3.deserialize(copy, was)
    [%{"user_version" => ran}] = Explore.Database.query(copy, "pragma user_version")
    for statement <- Enum.drop(schema, ran), do: Explore.Database.query(copy, statement)
    if schema != [], do: Explore.Database.query(copy, "pragma user_version = #{length(schema)}")
    Explore.Database.query(copy, "begin")
    result = fun.(copy)
    Explore.Database.query(copy, "commit")
    {:ok, now} = Exqlite.Sqlite3.serialize(copy)
    Exqlite.Sqlite3.close(copy)

    # Where it wrote nothing, it's answered from its copy. Where it wrote, it's kept at one step, if nobody wrote
    # since, or it runs again.
    if now == was do
      result
    else
      Explore.step("transaction commits", {:write, {Explore.Database}})

      if Explore.Database.snapshot() == was do
        Explore.Database.restore(now)
        result
      else
        transaction(nil, schema, fun, [])
      end
    end
  end

  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)

  # A timer is set in a transaction of its own, in the app's own database, as `Database.timer/5` does for a call.
  def timer(db_or_call, tool, inputs, at, every \\ nil)
  def timer(%OneCore.Call{}, tool, inputs, at, every), do: transaction(nil, [], &Database.Timers.set(&1, tool, inputs, at, every))
  def timer(db, tool, inputs, at, every), do: Database.Timers.set(db, tool, inputs, at, every)
end

defmodule OneCore.Hooks.Told do
end

# OpenTelemetry's tracer, which `Vault.Fetch` records its requests with: nothing here is traced.
defmodule OpenTelemetry.Tracer do
  defmacro with_span(_name, _options, do: block), do: block
  def set_attribute(_name, _value), do: :ok
  def set_status(_code, _message), do: :ok
end

# The outside service's token address (`assumptions.exs`): a refresh token it gave is good once, and one sent again ends
# the one that's good now (RFC 9700 4.14.2), and a code is good once (RFC 6749 4.1.2); what it says is the model
# checker's ask, which the internet may lose.
defmodule Req do
  def post(_url, options) do
    form = Map.new(options[:form], fn {key, value} -> {to_string(key), value} end)
    grant = form["grant_type"]
    who = Process.get(:explore) |> elem(1)
    :ets.insert(Explore.Database, {{:sent_from, Process.get(:server)}})

    case Explore.ask("the service's token address, #{grant}", {:write, {:service}}, fn -> Service.token(form, who) end) do
      {:ok, answer} ->
        with {:ok, %{status: 200, body: tokens}} <- answer do
          for token <- [tokens["access_token"], tokens["refresh_token"]], token, do: :ets.insert(Explore.Database, {{:delivered, token}, who})
        end

        answer

      # What was sent, as its answer never came: whether the service had it, only it knows.
      :timeout ->
        :ets.insert(Explore.Database, {{:unanswered, form["refresh_token"] || form["code"], who}})
        {:error, :timeout}
    end
  end
end

# What the Google app's tools do with the network's client, which is in its server's environment.
defmodule GoogleAccount do
  def call("oauth_client", _inputs), do: %{client_id: "id", client_secret: "shh", authorize: "https://accounts.example/auth"}
end

# The network's edge, which alone opens what's sealed to it, and makes the token requests a sign-in needs with it
# (`apps/vault/edge/secrets.ts`): here, what's sealed says what it is, for which item and field and which sites, and
# opens only as that, and the edge's request is the service's, which the internet may lose as it may a server's.
defmodule OneCore.Edge do
  def ask!(request, "/vault/secrets/" <> what) do
    case Edge.answer(what, JSON.decode!(request[:body])) do
      {:ok, answer} -> %{status: 200, body: JSON.encode!(answer)}
      {:refused, why} -> %{status: 422, body: JSON.encode!(%{error: why})}
    end
  end
end

defmodule Edge do
  def sealed(artifact, field, value, hosts),
    do: %{"sealed" => JSON.encode!([artifact, field, value, hosts]), "length" => String.length(value), "sha256" => Vault.Secrets.sha256(value)}

  @doc "What `given` is, of `artifact`'s `field`, with the sites it's for: a value as it is, or one sealed for it."
  def opened(artifact, field, %{"sealed" => sealed} = given) do
    [of, named, value, hosts] = JSON.decode!(sealed)
    if of != (given["artifact"] || artifact) or named != (given["field"] || field), do: throw({:refused, "That isn't #{field} of that item."})
    {value, hosts}
  end

  def opened(_artifact, _field, %{"value" => value} = given), do: {value, given["hosts"]}

  @doc """
  Why the edge opened a secret for nobody's asking, as `vaultOpened` says (`apps/sign-in/edge/signed.ts`), or nil: where its
  person granted it (`:granted`), or, for a token request (`moving`), where it opened tokens it made just now, which
  move to their item for anyone (`:moved`). Neither is set unless a check sets it, so no other check sees it.
  """
  def unproven(moving) do
    flag = fn name -> :ets.lookup(Explore.Database, name) == [{name, true}] end
    if flag.(:untrusted) and not flag.(:granted) and not (moving and flag.(:moved)), do: "nothing a device signed says it was asked"
  end

  def answer(what, asked) do
    {:ok, answered(what, asked)}
  catch
    {:refused, why} -> {:refused, why}
  end

  defp answered("seal", %{"artifact" => artifact, "fields" => fields, "hosts" => hosts}) do
    %{sealed: Map.new(fields, fn {field, given} -> {field, sealed(artifact, field, elem(opened(artifact, field, given), 0), hosts)} end)}
  end

  defp answered("token", %{"artifact" => artifact, "url" => url, "form" => form, "secret" => secret, "hosts" => hosts}) do
    opened = Map.new(secret, fn {field, given} -> {field, opened(artifact, field, given)} end)
    hosts = if opened["refresh_token"], do: elem(opened["refresh_token"], 1), else: hosts

    case Req.post(url, form: Map.merge(form, Map.new(opened, fn {field, {value, _hosts}} -> {field, value} end))) do
      {:ok, %{status: 200, body: tokens}} ->
        sealed = for field <- ~w(access_token refresh_token), tokens[field], into: %{}, do: {field, sealed(artifact, field, tokens[field], hosts)}
        Map.merge(%{status: 200, sealed: sealed, expires_in: tokens["expires_in"], claims: %{}}, if(why = Edge.unproven(true), do: %{unproven: why}, else: %{}))

      {:ok, %{status: status, body: body}} ->
        %{status: status, error: body["error"]}

      {:error, _unreached} ->
        throw({:refused, "oauth2.example couldn't be reached for tokens."})
    end
  end
end

defmodule Service do
  @doc "Starts what the service holds: the refresh token that's good now, and the codes that are."
  def start(refresh, codes) do
    :ets.insert(Explore.Database, [{:valid, refresh}, {:codes, codes}, {:issued, 0}])
  end

  def valid, do: :ets.lookup_element(Explore.Database, :valid, 2)

  # Whether a token the service gave reached a request that wasn't cut short, as `run.results` says.
  def reached?(token, results) do
    case :ets.lookup(Explore.Database, {:delivered, token}) do
      [{_, who}] -> results[who] != :cut
      [] -> false
    end
  end

  def token(%{"grant_type" => "refresh_token", "refresh_token" => sent}, who) do
    :ets.insert(Explore.Database, {{:sent, sent, who}})

    cond do
      sent == valid() ->
        {:ok, %{status: 200, body: issue()}}

      # One it gave and rotated, sent again: it ends the one that's good now too (RFC 9700 4.14.2).
      sent =~ ~r/^r\d+$/ ->
        :ets.insert(Explore.Database, {:valid, nil})
        {:ok, %{status: 400, body: %{"error" => "invalid_grant"}}}

      true ->
        {:ok, %{status: 400, body: %{"error" => "invalid_grant"}}}
    end
  end

  def token(%{"grant_type" => "authorization_code", "code" => code}, who) do
    codes = :ets.lookup_element(Explore.Database, :codes, 2)
    :ets.insert(Explore.Database, {{:redeemed, code, who}})

    if code in codes do
      :ets.insert(Explore.Database, {:codes, codes -- [code]})
      {:ok, %{status: 200, body: issue()}}
    else
      {:ok, %{status: 400, body: %{"error" => "invalid_grant"}}}
    end
  end

  defp issue do
    n = :ets.update_counter(Explore.Database, :issued, 1)
    :ets.insert(Explore.Database, {:valid, "r#{n}"})
    %{"access_token" => "a#{n}", "refresh_token" => "r#{n}", "expires_in" => 3600}
  end

  @doc "How often `token` was sent to the token address, by each request."
  def sent(token), do: for([who] <- :ets.match(Explore.Database, {{:sent, token, :"$1"}}), do: who)

  @doc "The servers a token request was sent from, with its client's secret."
  def sent_from, do: for([server] <- :ets.match(Explore.Database, {{:sent_from, :"$1"}}), do: server)

  @doc "Who sent the code `code` to be redeemed."
  def redeemed(code), do: for([who] <- :ets.match(Explore.Database, {{:redeemed, code, :"$1"}}), do: who)

  @doc "Who sent `token` and heard no answer."
  def unanswered(token), do: for([who] <- :ets.match(Explore.Database, {{:unanswered, token, :"$1"}}), do: who)
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(apps/vault/server/vault/public_suffix.ex apps/vault/server/vault/store.ex apps/vault/server/vault/items.ex
                 apps/vault/server/vault/access.ex apps/vault/server/vault/fetch.ex apps/vault/server/vault/requests.ex
                 apps/vault/server/vault/handles.ex apps/vault/server/vault/sign_ins.ex apps/vault/server/vault/secrets.ex),
      do: Code.require_file(file, root)
end)

Logger.configure(level: :error)
Application.put_env(:one_core, :address, "https://net.example")

defmodule World do
  @doc "What a field of an item holds, as the edge would open it: its value, sealed or kept from before."
  def value(nil, _field), do: nil

  def value(item, field) do
    case Vault.Items.field(item, field) do
      %{"sealed" => sealed} -> Enum.at(JSON.decode!(sealed), 2)
      %{"value" => value} -> value
      nil -> nil
    end
  end

  @items "users/alice/made/vault/items/"
  def call(opts \\ []), do: struct(OneCore.Call, [actor: "users/alice", subject: "users/alice", app: "vault", app_artifact: "network/apps/vault"] ++ opts)
  def db(call), do: Vault.Store.own(call)
  def rows(sql, values \\ []), do: Explore.Database.query(nil, sql, values)

  @doc "A fresh environment: the model checker's bucket and database, and what `setup` makes in them, once."
  def start(setup) do
    fn ->
      :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
      Explore.Bucket.start()
      Explore.Database.start()
      Explore.once(setup)
    end
  end

  # An item as `Vault.Store.create/4` makes it, with an id of ours: a random one would be a different step's name in each
  # VM, where a check's workers must run the same interleavings.
  def create(call, id, name, record) do
    db = db(call)
    Vault.Store.transaction(call, db, &Vault.Store.query(&1, "insert into artifacts (id, name) values (?, ?)", [id, name]))
    :ok = OneCore.Artifact.write(Vault.Store.root(db), "#{id}/item", JSON.encode!(Map.merge(record, %{"id" => id, "name" => name, "changed" => 0})))
  end

  @doc "A sign-in's item, signed in with a refresh token that's the service's, and its person's own client, unless it's the network's."
  def signed_in(call, own_client \\ true) do
    if own_client, do: client(call)

    create(call, "i1", "Google a", %{
      "kind" => "account",
      "type" => nil,
      "app" => "apps/google",
      "hosts" => ["api.example"],
      "access" => ["apps/google"],
      "oauth" => %{"name" => "Google", "token" => "https://oauth2.example/token", "client" => "Google client", "expires" => 0},
      "fields" => [%{"name" => "access_token", "value" => "a0", "secret" => true}, %{"name" => "refresh_token", "value" => "r0", "secret" => true}],
      "contents" => %{},
      "status" => nil,
      "added" => nil
    })
  end

  @doc "The OAuth client a sign-in uses."
  def client(call) do
    create(call, "c1", "Google client", %{"kind" => "password", "type" => nil, "app" => nil, "hosts" => ["oauth2.example"], "access" => ["agents"], "oauth" => nil, "fields" => [%{"name" => "client_id", "value" => "id", "secret" => false}, %{"name" => "client_secret", "value" => "shh", "secret" => true}], "contents" => %{}, "status" => nil, "added" => nil})
  end

  def item(call, name \\ "Google a"), do: Vault.Store.find(call, db(call), name)

  @doc "Has the request that calls this stand for the server `server`, which answers the relay while it runs."
  def serve(server), do: :ets.insert(Explore.Database, {{:serving, server}, self()})
  def items_artifact, do: @items
end
