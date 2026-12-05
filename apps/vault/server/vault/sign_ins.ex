defmodule Vault.SignIns do
  @moduledoc """
  A sign-in to an outside service for an app, by OAuth 2 (RFC 6749) with PKCE (RFC 7636), whose tokens become an item
  of its person's, and their renewal.

  A sign-in moves once (`@moves`):

      started --tokens kept------------------> ok
      started --they said no at the service--> cancelled
      started --anything else----------------> failed

  It's `started` as its link is given, and kept by its `state` with where it began (`began/1`): an app's screen, an
  agent, or `one` in a terminal. Its service sends its person's browser back, which swaps its code for tokens once
  (`returned/4`) and moves it, written once from `started` (`move!/4`), so its page shows the same ending however
  often it's opened, until it's let go with the rest that waited too long. Try Again on one that didn't sign in, waited too long (`@waits`) or was opened in another browser
  starts another as it began.

  The protocol is ours, not a library's: what it needs (a link, a code swapped for tokens, a renewal, an ID token's
  claims) is four small requests over Req, which One Core already has, where a library would be a new dependency of
  every server for one app, and none keeps tokens as an item does. An ID token's claims aren't checked against its
  signature, as it came straight from the service's token address over TLS (OpenID Connect Core 3.1.3.7).
  """

  alias OneCore.{Artifact, Call, User}
  alias Vault.{Access, Items, Secrets, Store}

  @moves %{"started" => ~w(ok cancelled failed)}

  # How long a sign-in waits for its browser, and how long one is kept after, so its page still says how it ended and
  # starts it again, in seconds.
  @waits 600
  @kept 86_400

  # What a sign-in's page says in a browser its link wasn't opened in, and of one that waited too long.
  @elsewhere "Finish signing in in the browser you began in, or start it again."
  @waited "This sign-in waited too long. Start it again."

  @doc "The states a sign-in is in."
  def states, do: ["started" | @moves["started"]]

  @doc "What a sign-in is to start with, from what an app gave, or what was kept of that."
  def service(given) do
    %{
      name: given["name"],
      authorize: given["authorize"],
      token: given["token"],
      scopes: given["scopes"],
      hosts: Items.hosts!(given["hosts"]),
      client: given["client"],
      params: given["params"] || %{}
    }
  end

  @doc "Starts a sign-in for `app`, `started`, and gives the link its person opens."
  def start(call, db, service, app, item, began, apps) do
    address = address()

    Store.quietly("Starting the sign-in", fn ->
      {state, verifier} = {"#{Base.url_encode64(call.subject, padding: false)}.#{Store.random(24)}", Store.random(48)}
      service = %{service | authorize: client(call, db, service, app)["authorize"]}
      if not String.contains?(item, "{{"), do: ours!(Store.find(call, db, item), app, service.name)

      Store.transaction(call, db, fn d ->
        Store.query(d, "delete from sign_ins where at < ?", [Store.now() - @kept])

        Store.query(
          d,
          "insert into sign_ins (state, verifier, service, app, item, at, began, apps) values (?, ?, ?, ?, ?, ?, ?, ?)",
          [state, verifier, JSON.encode!(service), app, item, Store.now(), JSON.encode!(began), JSON.encode!(apps)]
        )
      end)

      # Its person opens it at the network's edge, which keeps the browser that did (`opened/4`).
      address <> "/vault/start?" <> URI.encode_query(%{"state" => state})
    end)
  end

  @doc """
  Where a sign-in began, which says how its page ends: on an agent, named as its person let it in (an assistant
  somewhere else, which comes in over the web, among their devices as `sign-in` lists them) or as it says it's
  called (an MCP client on a device of theirs, through `one mcp`), or "your assistant" where it says nothing; in a
  terminal, by `one`; or on an app's screen, the Vault's.
  """
  def began(call) do
    client = Call.client(call) || %{}
    said = client["title"] || client["name"]
    sign_in = Call.app(call, "sign-in")
    device = if client["web"], do: sign_in.device(call)

    cond do
      device["kind"] == "assistant" -> %{agent: device["name"]}
      client["name"] == "one-cli" -> %{cli: true}
      sign_in.screen?(call) -> %{screen: "settings#section&app=vault&section=accounts"}
      said -> %{agent: said}
      is_binary(client["device"]) -> %{agent: "your assistant"}
      true -> %{screen: "settings#section&app=vault&section=accounts"}
    end
  end

  @doc """
  The service sent its person back: what its page shows. Whoever came back is nobody the network knows: what says
  whose sign-in this finishes is its `state`, which only the browser that began it was given, and which starts with
  whose it is. A server that passed this on has checked that, and asks for whoever's it is, by nobody.
  """
  def callback(%Call{actor: actor} = call, %{"state" => state} = inputs) do
    with [whose, _random] <- String.split(state, "."),
         {:ok, owner} <- Base.url_decode64(whose, padding: false),
         true <- User.owner?(owner),
         true <- actor == User.link("#{owner}/#{state}") or (actor == nil and call.subject == owner) do
      call = %{call | subject: owner, actor: nil}
      db = Store.own(call)

      sign_in =
        case Store.transaction(call, db, &Store.query(&1, "select * from sign_ins where state = ?", [state])) do
          [sign_in] -> kept(call, db, sign_in)
          [] -> raise Call.Refused, "This sign-in isn't waiting any more. Start it again."
        end

      # What its page shows when it can't finish: how it began, so it can start again (`again/3`), never only words.
      cond do
        inputs["again"] -> again(call, db, sign_in)
        stale?(sign_in) -> unfinished(sign_in, @waited)
        inputs["open"] -> opened(call, db, sign_in, inputs["open"])
        not browser?(sign_in, inputs["browser"]) -> unfinished(sign_in, @elsewhere)
        sign_in["ending"] -> ending(sign_in, JSON.decode!(sign_in["ending"]))
        true -> returned(call, db, sign_in, inputs)
      end
    else
      _ -> raise Call.Refused, "This sign-in isn't one this network began."
    end
  end

  @doc """
  How a sign-in is going, for the page that shows it: `started`, or how it ended, with who signed in (`account`) or
  what went wrong (`problem`). It's its person's, by its `state`, which starts with whose it is.
  """
  def status(call, db, state) do
    case Store.transaction(call, db, &Store.query(&1, "select * from sign_ins where state = ?", [state])) |> Enum.map(&kept(call, db, &1)) do
      [%{"ending" => nil} = sign_in] ->
        if stale?(sign_in),
          do: sign_in |> unfinished(@waited) |> Map.take([:service, :status, :problem]),
          else: %{service: JSON.decode!(sign_in["service"])["name"], status: "started"}

      [sign_in] -> sign_in |> ending(JSON.decode!(sign_in["ending"])) |> Map.take([:service, :status, :account, :problem])
      [] -> raise Call.Refused, "This sign-in isn't waiting any more. Start it again."
    end
  end

  # It ends as the service said, written once. Its code is swapped for tokens once too: a service refuses one sent
  # again, and may end the tokens it gave for it (RFC 6749 4.1.2), so of a browser that came back twice, as a reload
  # or a call passed on again does, only the first finishes it, and the other says it's finishing, writing nothing.
  defp returned(call, db, sign_in, inputs) do
    finishing = "update sign_ins set finishing = ? where state = ? and finishing is null and ended is null returning state"
    ended = "select ending from sign_ins where state = ?"

    case Store.transaction(call, db, &{Store.query(&1, finishing, [Store.now(), sign_in["state"]]), Store.query(&1, ended, [sign_in["state"]])}) do
      {[_finishing], _ended} -> finish(call, db, sign_in, inputs)
      {[], [%{"ending" => ending}]} when is_binary(ending) -> ending(sign_in, JSON.decode!(ending))
      {[], _ended} -> unfinished(sign_in, "This sign-in is being finished already. See how it ends in Vault, under Accounts.")
    end
  end

  defp finish(call, db, sign_in, inputs) do
    service = JSON.decode!(sign_in["service"])

    ending =
      try do
        Store.quietly("Finishing the sign-in", fn ->
          cond do
            # RFC 6749 4.1.2.1: they said no.
            inputs["error"] == "access_denied" -> %{"status" => "cancelled"}
            why = inputs["error"] -> raise "#{service["name"]} didn't sign you in: #{why}."
            true -> signed!(call, db, sign_in, service, inputs["code"])
          end
        end)
      rescue
        error in [RuntimeError, Call.Refused] -> %{"status" => "failed", "problem" => error.message}
      end

    move!(call, db, sign_in, ending)
  end

  # Swaps the code for tokens, which the service gives once, and keeps them in the item, for the app that began it.
  defp signed!(call, db, sign_in, service, code) do
    code || raise "#{service["name"]} sent no code back."
    # The edge seals its tokens for the item they're kept in: the one a sign-in again names, or else a new one, which
    # is made as it's kept. One whose name is of an item there already moves them there (`moved/4`).
    named = if not String.contains?(sign_in["item"], "{{"), do: Store.find(call, db, sign_in["item"])
    id = (named && named["id"]) || Store.random(9)
    hosts = Enum.uniq(((named && named["hosts"]) || []) ++ service["hosts"] ++ [Vault.Fetch.site!(URI.parse(service["token"]))])
    tokens = exchange(call, db, service, sign_in["app"], code, sign_in["verifier"], address() <> "/vault/callback", Store.artifact(db, id), hosts)
    name = signed_in(sign_in["item"], service, tokens)
    app = sign_in["app"]
    found = Store.find(call, db, name)
    ours!(found, app, service["name"])
    {id, tokens} = if found && found["id"] != id, do: {found["id"], moved(db, tokens, id, found, hosts)}, else: {id, tokens}
    account = tokens["claims"]["email"]
    ending = Map.merge(%{"status" => "ok", "item" => name}, if(is_binary(account), do: %{"account" => account}, else: %{}))

    # How it ends once its tokens are kept, written first, so a server stopping between keeping them and writing its
    # ending leaves a sign-in whose item says it kept them (`kept/3`).
    Store.transaction(call, db, &Store.query(&1, "update sign_ins set kept = ? where state = ?", [JSON.encode!(ending), sign_in["state"]]))

    # Signed in, it's ready: whatever it needed of its person is done, and the app they signed in for has access, as
    # their signing in says.
    Items.write!(call, db, name, Map.put(Items.kept_by(call, app, name, service["hosts"]), "id", id), :person, fn record ->
      # Its new tokens first, which the edge seals again for any new site with nobody's device asking, as it made them.
      record
      |> kept_tokens(service, tokens)
      |> Items.add_hosts(call, db, service["hosts"])
      |> put_in(["oauth", "sign_in"], sign_in["state"])
      |> Map.put("status", nil)
      |> Map.update!("access", &Enum.uniq(&1 ++ [app]))
    end)

    Access.in_step(call, db, app, true)
    Call.changed(call)
    ending
  end

  # A sign-in as it ended: one whose tokens its item kept ended `ok`, as it was about to write when its server stopped,
  # and writes it now. One that didn't keep them may still be finishing, and ends as before: failed, or waiting too long.
  defp kept(call, db, %{"ended" => nil, "kept" => kept} = sign_in) when is_binary(kept) do
    ending = JSON.decode!(kept)
    item = Store.find(call, db, ending["item"])

    if item && get_in(item, ["oauth", "sign_in"]) == sign_in["state"] do
      move!(call, db, sign_in, ending)
      [kept] = Store.transaction(call, db, &Store.query(&1, "select * from sign_ins where state = ?", [sign_in["state"]]))
      kept
    else
      sign_in
    end
  end

  defp kept(_call, _db, sign_in), do: sign_in

  # Moves a sign-in from started to how it ended (`@moves`), once: a second return finds the first's ending, which
  # is what it answers, never one it didn't write.
  defp move!(call, db, sign_in, %{"status" => to} = ending) do
    if to not in @moves["started"], do: raise(Call.Refused, "A sign-in doesn't go from started to #{to}.")

    kept =
      Store.transaction(call, db, fn d ->
        case Store.query(d, "update sign_ins set ended = ?, ending = ? where state = ? and ended is null returning ending", [to, JSON.encode!(ending), sign_in["state"]]) do
          [%{"ending" => written}] -> written
          [] -> Store.query(d, "select ending from sign_ins where state = ?", [sign_in["state"]]) |> List.first() |> Map.fetch!("ending")
        end
      end)

    ending(sign_in, JSON.decode!(kept))
  end

  # What its page shows: how it ended, and where it began.
  defp ending(sign_in, ending) do
    %{
      service: JSON.decode!(sign_in["service"])["name"],
      began: JSON.decode!(sign_in["began"]),
      apps: JSON.decode!(sign_in["apps"])
    }
    |> Map.merge(Map.new(ending, fn {key, value} -> {String.to_existing_atom(key), value} end))
  end

  # One that waited longer than `@waits` for its browser can't finish.
  defp stale?(%{"ended" => nil, "at" => at}), do: at <= Store.now() - @waits
  defp stale?(_sign_in), do: false

  # What its page shows of one that can't finish, with nothing written: it didn't sign in, and says why.
  defp unfinished(sign_in, problem), do: ending(sign_in, %{"status" => "failed", "problem" => problem})

  # Try Again: one that didn't sign in, or can't finish, starts another, as it began, for the same app and item.
  # Whoever holds its state may, as they could have opened its link: only one that signed in doesn't start again.
  defp again(call, db, %{"ended" => ended} = sign_in) when ended in [nil, "cancelled", "failed"] do
    service = service(JSON.decode!(sign_in["service"]))
    began = JSON.decode!(sign_in["began"])
    apps = JSON.decode!(sign_in["apps"])
    url = start(call, db, service, sign_in["app"], sign_in["item"], began, apps)
    %{service: service.name, status: "started", began: began, apps: apps, url: url}
  end

  defp again(_call, _db, _sign_in), do: raise(Call.Refused, "Only a sign-in that didn't sign you in starts again.")

  # A sign-in's tokens go only to the service's own sites, where the app that asks says they go: its token address's
  # site, which its person chose (`start/7`), or a site under the same registrable domain (`Vault.PublicSuffix`), as
  # a browser decides whose cookie a site may set, or one of its client's sites. A token address with none, an IP
  # address or a public suffix itself, has no other.
  defp own!(service, client_hosts) do
    token = URI.parse(service.token)
    domain = Vault.PublicSuffix.registrable(token.host)

    for site <- service.hosts,
        site not in client_hosts,
        site != Vault.Fetch.site!(token),
        host = hd(String.split(site, ":")),
        domain == nil or Vault.PublicSuffix.registrable(host) != domain do
      raise Call.Refused, "#{service.name}'s tokens go only to its own sites, or #{service.client}'s, and #{site} isn't one."
    end
  end

  # The client a sign-in uses: its person's own item of that name, or else the network's, which belongs to the app the
  # sign-in is for (`oauth_client`), as a workplace registers one OAuth client for all its staff and its owners give the
  # app it. What signs its person in is its client_id and sign-in page; its secret goes only to the edge, with a token
  # request (`tokens/8`).
  defp client(call, db, service, app) do
    case Store.find(call, db, service.client) do
      nil -> Map.take(Call.tool(call, Items.app_name(call, app), "oauth_client", %{}), ["client_id", "authorize"])
      found -> described(call, db, service, found, app)
    end
  end

  # What a sign-in needs of its person's own client: its client_id and where its person signs in. An app signs in with a client
  # switched on for it, and nothing else of its person's. The code and its verifier go to the token address, which
  # redeems them for tokens, as its client_secret does: only to one of the client's sites, which its person chose.
  defp described(call, db, service, found, app) do
    found = Access.may!(found, {:app, app})
    client = Items.fields(found)

    client["client_id"] ||
      raise Call.Refused, "#{service.client} has no client_id. Keep the one #{service.name} gave you there."

    if not Vault.Fetch.to?(service.token, found["hosts"]),
      do: raise(Call.Refused, "#{service.client}'s sign-ins go only to its sites, and #{service.name}'s token address isn't one. Its person adds it, in the Vault.")

    own!(service, found["hosts"])
    %{"client_id" => client["client_id"], "authorize" => authorize!(call, db, service, found, client, app)}
  end

  # Where its person signs in to the service: the client's own sign-in page, which the client item keeps. A client
  # kept before items kept it takes the first page an app it was switched on for names, and keeps it from then on, so
  # no other app sends its person anywhere else with it. It's a web page over https that names nobody before its
  # site: never a script (`javascript:`), a file or a page sent in the clear.
  defp authorize!(call, db, service, found, client, app) do
    authorize = client["authorize"] || service.authorize || ""
    uri = URI.parse(authorize)

    if not (uri.scheme == "https" and is_binary(uri.host) and uri.userinfo == nil),
      do: raise(Call.Refused, "#{service.client}'s sign-in page is an https address.")

    if client["authorize"] == nil,
      do: Items.write!(call, db, found["name"], nil, {:app, app}, &Items.put_field(&1, db, "authorize", authorize, false))

    authorize
  end

  # Its link opened, in the browser its person's edge says `browser` (a random value it keeps in a cookie): the first
  # to open it is the only one it finishes in, as OAuth 2.1 binds a request's state to its user agent (RFC 9700
  # 4.7.1). Gives where the service's page is, asked for a code that only its verifier redeems.
  defp opened(call, db, sign_in, browser) when is_binary(browser) and byte_size(browser) >= 32 do
    opened =
      Store.transaction(call, db, fn d ->
        Store.query(d, "update sign_ins set browser = ? where state = ? and browser is null and ended is null returning state", [hashed(browser), sign_in["state"]])
      end)

    cond do
      sign_in["ending"] ->
        ending(sign_in, JSON.decode!(sign_in["ending"]))

      opened == [] ->
        unfinished(sign_in, "This sign-in was opened already, in another browser. Start it again.")

      true ->
        service = service(JSON.decode!(sign_in["service"]))
        client = client(call, db, service, sign_in["app"])
        url = link(service, client["client_id"], address() <> "/vault/callback", sign_in["state"], sign_in["verifier"])
        %{service: service.name, status: "started", began: JSON.decode!(sign_in["began"]), apps: JSON.decode!(sign_in["apps"]), url: url}
    end
  end

  defp opened(_call, _db, _sign_in, _browser), do: raise(@elsewhere)

  defp browser?(%{"browser" => kept}, browser) when is_binary(kept) and is_binary(browser),
    do: :crypto.hash_equals(kept, hashed(browser))

  defp browser?(_sign_in, _browser), do: false

  defp hashed(browser), do: Base.encode16(:crypto.hash(:sha256, browser), case: :lower)

  # A sign-in writes only into an item a sign-in to the same service made, which the app keeps or uses, as signing in
  # again does, never into another of its person's.
  defp ours!(nil, _app, _service), do: :ok

  defp ours!(found, app, service) do
    if not (found["oauth"]["name"] == service and app in [found["app"] | found["access"]]),
      do: raise(Call.Refused, "#{found["name"]} is in the Vault already, and no sign-in to #{service} for this app made it.")
  end

  # The item a sign-in's tokens become: its name, with any {{<claim>}} filled in from who the service says signed in.
  defp signed_in(name, service, tokens) do
    claims = tokens["claims"] || %{}

    Regex.replace(~r/\{\{([A-Za-z0-9_]+)\}\}/, name, fn _all, claim ->
      case claims[claim] do
        value when is_binary(value) and value != "" -> value
        _ -> raise "#{service["name"]} didn't say who signed in. Sign in again."
      end
    end)
  end

  @doc """
  An item with its tokens renewed, unless another call renewed them since `had`. A refresh token is spent
  once, wherever it's spent from: a service may give a new one with each renewal and end the old (RFC 6749 6), and
  one that's sent an old one again ends the new one too (RFC 9700 4.14.2), so two servers spending one would have
  their person sign in again for nothing. So a renewal is claimed in the item first, by a conditional write of its
  record (`Store.change!/3`), and only its claimer spends the refresh token, outside any transaction. A call that finds
  another's claim uses the access token it has while that's good, and is otherwise told to try again in a moment,
  never to sign in again. A claim goes as its tokens are kept or its renewal fails, or is taken over once its
  claimer is gone (`gone?/2`). No clock decides that: one that's off only asks sooner or later.
  """
  def renewed(call, db, item, had) do
    Items.fields(item)["refresh_token"] || raise Call.Refused, "#{item["name"]} has no way to renew its sign-in. Sign in again."
    mine = Store.random(9)
    claimer = %{"id" => mine, "at" => Store.now(), "server" => call.server, "process" => process()}
    claimed = Store.change!(db, item, &claim(&1, had, claimer, fn renewing -> gone?(call, renewing) end))
    cond do
      Items.fields(claimed)["access_token"] != had["access_token"] -> claimed
      claimed["oauth"]["renewing"]["id"] == mine -> renew!(call, db, claimed, mine)
      claimed["oauth"]["expires"] > Store.now() -> claimed
      true -> raise Call.Refused, "#{item["name"]}'s sign-in is being renewed. Try again in a moment."
    end
  end

  # How long, in seconds, a renewal another server claimed goes before this one asks whether that server is there: far
  # longer than a request for tokens takes (`token_request/3` waits 15 s for an answer). It's how soon one whose server
  # stopped is taken over, never whether: a clock that's off asks sooner or later, and a server that answers keeps it.
  @renews 120

  # How long, in milliseconds, the network's relay has to say whether a server answers its ping.
  @asked 1_500

  # An item whose renewal is claimed for `claimer`, unless its tokens were renewed since `had`, or another's claim
  # holds, which it does until its claimer is `gone`.
  defp claim(record, had, claimer, gone) do
    renewing = record["oauth"]["renewing"]

    if Items.fields(record)["access_token"] != had["access_token"] or (renewing && not gone.(renewing)),
      do: record,
      else: put_in(record, ["oauth", "renewing"], claimer)
  end

  # Whether a renewal's claimer is gone, so it won't spend the refresh token: on this server, its process isn't
  # running (it ended, or the server started again since); on another, that server doesn't answer the relay once the
  # claim is `@renews` old, as one that stopped doesn't. A claim this server's build before kept says neither, and its
  # claimer stopped with that build.
  defp gone?(call, %{"server" => server, "process" => process}) when server == call.server, do: not running?(process)

  defp gone?(_call, %{"server" => server, "at" => at}) when is_binary(server),
    do: at <= Store.now() - @renews and OneCore.Servers.answers?(server, @asked) != true

  defp gone?(_call, _claim_of_a_build_before), do: true

  # This process, as a claim names it: with this run of the server's VM, as a pid is only this run's.
  defp process, do: "#{run()}/#{:erlang.pid_to_list(self())}"

  defp running?(process) do
    case String.split(process, "/", parts: 2) do
      [run, pid] -> run == run() and Process.alive?(:erlang.list_to_pid(String.to_charlist(pid)))
      _ -> false
    end
  end

  # A random id of this run of the VM, made once, as the first claim on it asks.
  defp run do
    with nil <- :persistent_term.get({:vault, :run}, nil) do
      :global.trans({{:vault, :run}, self()}, fn ->
        with nil <- :persistent_term.get({:vault, :run}, nil), do: tap(Store.random(9), &:persistent_term.put({:vault, :run}, &1))
      end, [node()])
    end
  end

  defp let_go(record, mine) do
    if get_in(record, ["oauth", "renewing", "id"]) == mine, do: update_in(record, ["oauth"], &Map.delete(&1, "renewing")), else: record
  end

  # Spends the refresh token the item holds, claimed for `mine`, and keeps what the service gave for it.
  defp renew!(call, db, item, mine) do
    refresh = Items.fields(item)["refresh_token"]

    renewal =
      try do
        renew(call, db, item)
      rescue
        error in [RuntimeError, Call.Refused, Secrets.Unproven] ->
          Store.change!(db, item, &let_go(&1, mine))
          reraise error, __STACKTRACE__
      end

    case renewal do
      {:ok, tokens} -> renewed_away(call, db, Store.change!(db, item, &renewed_with(&1, refresh, tokens, mine)), tokens["unproven"])
      :ended -> ended!(call, db, item, refresh, mine)
    end
  end

  # A renewal the edge opened with no `unproven` may be tokens it moved to the item for anybody (a sign-in's new ones),
  # which says nothing of a grant, so only a use that says one wasn't allowed asks (`Vault.Items.away/4`), and none
  # clears the ask: that's a use that was granted, as a call's `fetch` is.
  defp renewed_away(_call, _db, item, nil), do: item
  defp renewed_away(call, db, item, unproven), do: Items.away(call, db, item, unproven)

  # Whether an item's person is asked to sign in again: what a renewal fixes, unlike being asked to allow it while
  # they're away (`Vault.Items.away/4`).
  defp signing_in?(record), do: get_in(record, ["status", "state"]) == "needs_action" and get_in(record, ["status", "action", "tool"]) != "grant"

  # The tokens a renewal of `refresh` gave, kept unless the item holds another refresh token now, as one signed in
  # again does, whose are the ones to use. Renewed, nothing says it must sign in again.
  defp renewed_with(record, refresh, tokens, mine) do
    record = let_go(record, mine)

    cond do
      Items.fields(record)["refresh_token"] != refresh -> record
      signing_in?(record) -> record |> kept_tokens(record["oauth"], tokens) |> Map.put("status", nil)
      true -> kept_tokens(record, record["oauth"], tokens)
    end
  end

  # The service says the refresh token `refresh` is no good any more (RFC 6749 5.2, `invalid_grant`: a Google client in
  # testing ends them after a week, and its person can revoke one), so only its person signing in again helps, unless
  # the item holds another one now. Only the call whose claim still holds says so: the item, with the one thing that
  # fixes it where its type has one (signing in again is the same as signing in), and its person, told once, as it
  # starts to; every call that needed it is told plainly, and fails.
  defp ended!(call, db, item, refresh, mine) do
    action = Items.sign_in_action(call, item)
    status = Map.merge(%{"state" => "needs_action", "message" => "Sign in again", "by" => item["app"] && Items.app_name(call, item["app"])}, if(action, do: %{"action" => action}, else: %{}))

    marked =
      Store.change!(db, item, fn record ->
        if Items.fields(record)["refresh_token"] == refresh and get_in(record, ["oauth", "renewing", "id"]) == mine,
          do: record |> let_go(mine) |> Map.put("status", status),
          else: record
      end)

    cond do
      Items.fields(marked)["refresh_token"] != refresh ->
        marked

      get_in(marked, ["status", "state"]) != "needs_action" ->
        raise Call.Refused, "#{item["name"]}'s sign-in is being renewed. Try again in a moment."

      not signing_in?(item) ->
        Call.changed(call)

        Store.notify(
          call,
          "#{item["name"]} needs signing in again",
          "#{item["oauth"]["name"]} ended its sign-in. Open it in Vault to sign in again.",
          "accounts#item=#{URI.encode_www_form(item["name"])}&owner=#{URI.encode_www_form(call.subject)}"
        )

        raise Call.Refused, "#{item["name"]} needs signing in again. Its person does that in Vault, under Accounts."

      true ->
        raise Call.Refused, "#{item["name"]} needs signing in again. Its person does that in Vault, under Accounts."
    end
  end

  # The tokens a token request gave, as the edge sealed them (`Vault.Secrets.token/6`), kept, and when they end.
  defp kept_tokens(record, service, tokens) do
    record =
      Enum.reduce(~w(access_token refresh_token), record, fn field, record ->
        if kept = tokens["sealed"][field], do: Items.put_kept(record, field, kept), else: record
      end)

    oauth = %{
      "name" => service["name"],
      "token" => service["token"],
      "client" => service["client"],
      "expires" => Store.now() + (tokens["expires_in"] || 3600)
    }

    # The sign-in that kept its tokens stays named as renewals keep theirs (`kept/3`).
    Map.put(record, "oauth", Map.merge(Map.take(record["oauth"] || %{}, ["sign_in"]), oauth))
  end

  # The link a sign-in begins at: the service's own page, asked for a code that only `verifier` redeems.
  defp link(service, client_id, back, state, verifier) do
    challenge = Base.url_encode64(:crypto.hash(:sha256, verifier), padding: false)

    query =
      Map.merge(service.params, %{
        "response_type" => "code",
        "client_id" => client_id,
        "redirect_uri" => back,
        "scope" => Enum.join(service.scopes, " "),
        "state" => state,
        "code_challenge" => challenge,
        "code_challenge_method" => "S256"
      })

    service.authorize <> "?" <> URI.encode_query(query)
  end

  defp exchange(call, db, service, app, code, verifier, back, artifact, hosts) do
    params = %{"grant_type" => "authorization_code", "code" => code, "redirect_uri" => back, "code_verifier" => verifier}

    case tokens(call, db, service, app, artifact, params, %{}, hosts) do
      {:ok, tokens} -> tokens
      {:error, _why, message} -> raise message
    end
  end

  # Tokens for the item's refresh token, which the edge opens, or `:ended` where the service says it's no good any more.
  defp renew(call, db, item) do
    refresh = %{"refresh_token" => Secrets.given(item)["refresh_token"]}

    case tokens(call, db, item["oauth"], item["app"], Store.artifact(db, item["id"]), %{"grant_type" => "refresh_token"}, refresh, Items.sites(item)) do
      {:ok, tokens} -> {:ok, tokens}
      {:error, "invalid_grant", _message} -> :ended
      {:error, _why, message} -> raise message
    end
  end

  # Tokens moved from the item `from` they were sealed for to `to`, as the edge seals them again (`Vault.Secrets`).
  defp moved(db, tokens, from, to, hosts) do
    fields = for {field, kept} <- tokens["sealed"], into: %{}, do: {field, %{sealed: kept["sealed"], artifact: Store.artifact(db, from)}}
    resealed = Secrets.ask!("seal", %{artifact: Store.artifact(db, to["id"]), fields: fields, hosts: Enum.uniq(Items.sites(to) ++ hosts)})
    Map.put(tokens, "sealed", resealed["sealed"])
  end

  # What a token request sends: what's spent for tokens, by the grant it is (RFC 6749 4.1.3, 6).
  @grant ~w(grant_type code redirect_uri code_verifier)

  # A token request with the client of `service`: its person's own, whose client_secret the edge opens, or the
  # network's, which the app `app` gives (`oauth_client`), as a workplace registers one OAuth client for all its staff.
  # The edge sends it with what's secret of it filled in (`secret`), and seals the tokens it gives for the item
  # `artifact` and `hosts`. A code or a refresh token is spent as it's sent, so it isn't sent again on its own. Gives
  # the tokens, or why not: the service's `error` (RFC 6749 5.2) and what's said of it.
  defp tokens(call, db, service, app, artifact, params, secret, hosts) do
    url = service["token"]
    Vault.Fetch.site!(URI.parse(url))

    {client, secret} =
      case Store.find(call, db, service["client"]) do
        nil ->
          client = Call.tool(call, Items.app_name(call, app), "oauth_client", %{})
          {Map.take(client, ["client_id", "client_secret"]), secret}

        found ->
          given = Secrets.given(found)["client_secret"]
          secret = if given, do: Map.put(secret, "client_secret", Map.put(given, :artifact, Store.artifact(db, found["id"]))), else: secret
          {%{"client_id" => Items.fields(found)["client_id"]}, secret}
      end

    form = params |> Map.take(@grant) |> Map.merge(client)

    case Secrets.token(call, artifact, url, form, secret, hosts) do
      {:ok, tokens} -> {:ok, tokens}
      {:error, why, status} -> {:error, why, "#{service["name"]} gave no tokens (#{status}#{if why, do: ": " <> why}). Sign in again."}
    end
  end

  defp address do
    Application.get_env(:one_core, :address) ||
      raise "A sign-in to an outside service finishes at the network's address, and this network has none."
  end
end
