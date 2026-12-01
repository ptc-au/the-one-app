defmodule OneCore.Mcp.Principal do
  @moduledoc """
  Who a request is by and who it's for, its principal (`OneCore.User` says who each is). Signing in is the network's
  edge, which tells One Core whose device a request came from: `asking/3` is the one place that's decided, and it asks
  the edge (`OneCore.Hooks.whose/1`). A device the edge doesn't place is nobody's, and nobody is refused everything.

  A request is for whoever it's from, unless it says who else: a group, the network, or a person. It then runs for
  them, with their artifacts, once the apps that validate `reach` say whoever asked is their `member`, or, for a tool
  of One Core's that says `installs` (what's installed for them), their `installer`, as a network's owner is of each
  person, as Google Workspace's admin assigns an app to one user. An app's tool runs only as far as whoever asked may
  what that app made for them (`OneCore.Apps.Calls`).
  """
  alias OneCore.{Hooks, Servers, User}

  @nobody "This device isn't signed in here. Sign in on it, or approve it from a device of yours."

  @doc """
  Who a request is by and who it's for, its actor and its subject: `{:ok, {actor, subject}, forwarded}`, or
  `{:error, why}`. `from` is the key of whatever sent it, which its connection proved, or `nil` for what came in at
  the network's address over the web. `said` is what the request says of itself, its `_meta`. `question` is whether
  it asks an app's hook a question, one that validates or mutates, whose answer goes only to whoever asked: any of the
  network's servers asks those as nobody, about whoever it's about, where only one acting for someone is believed
  about what they asked for, or about what happened.

  - `actor` and `subject`, from a server acting for whoever asked, are who that server was asked by and for: it
    passes on what it was asked, and `forwarded` says so: `:to` from a server that couldn't run it, and `true` from
    one that handed it to this one for what it holds (`OneCore.Call`). A scheduled job is asked by nobody, so its
    `actor` is `nil`, and the server acts for its `subject`. A server is believed about who asked only: whether they
    may ask for their subject, a group or the network, is asked here again, as it is of a device.
  - `link` is a sharing link, and whoever shows one is its holder.
  - `webhook` is an app's webhook, and it's from whoever its address leads to and for them: nobody's signed in at it,
    and the token in its address is all whoever asks it knows (`OneCore.Apps.Webhooks`).
  - `as` names a user to act as. It's for a network being built, to show who may do what with nobody signing
    in, and is refused unless the server's `:development` setting is on.
  - `device`, in what came in at the network's address, is the device the edge says it's from: it proved
    that there, as a connection proves a key here. Over a connection, it's the device a run of a client runs for,
    with `attestation` (`OneCore.User.device/2`).
  - `subject` names who else the request is for: a group, the network, or for a tool that `installs`, a person.

  Otherwise it's from whoever's device `from` is. `relations` are what whoever asked is to be of whoever else it's
  for, any one of them.
  """
  def asking(from, meta, question \\ false, relations \\ ["member"])

  def asking(from, %{"actor" => actor} = meta, question, relations) when is_binary(actor) or is_nil(actor) do
    said = {User.renamed(actor), User.renamed(meta["subject"])}
    acts_for = if is_binary(from), do: Servers.acts_for(from), else: []

    with {:ok, {actor, subject}} <- passed(acts_for, said, question),
         :ok <- if(actor, do: acts(actor, subject, relations), else: :ok),
         do: {:ok, {actor, subject}, if(meta["forwarded"] == "to", do: :to, else: meta["forwarded"] == true)}
  end

  # A public webhook is from whoever its address leads to, and for them, as a sharing link's holder is from the link:
  # nobody's signed in at it, and it asks only for its own webhook (`OneCore.Mcp`'s `confined/2`, and
  # `OneCore.Apps.Webhooks` for whose it is).
  def asking(_from, %{"webhook" => webhook}, _question, _relations) when is_binary(webhook) do
    case OneCore.Apps.Webhooks.named(webhook) do
      {:ok, owner, _app, _token} ->
        with :ok <- here(owner), do: {:ok, {owner, owner}, false}

      {:error, why} ->
        {:error, -32602, why}
    end
  end

  def asking(from, meta, _question, relations) do
    with {:ok, actor} <- by(from, meta),
         :ok <- here(actor),
         subject = User.renamed(Map.get(meta, "subject", actor)),
         :ok <- acts(actor, subject, relations),
         do: {:ok, {actor, subject}, false}
  end

  @doc """
  Who a request that a server passed on runs by and for, as `asking/4` takes it: `said`, `{actor, subject}`, as the
  server said them, where it acts for whoever asked's owner, or for the network (`acts_for`, who it acts for). Asked by
  any other of the network's servers, a `question` is answered as asked by nobody, about its subject: its answer goes
  only to that server, and a hook that validates answers the same whoever asked (`OneCore.Hooks` keeps it so). So a
  group's server running a member's call for the group asks the network's apps about it, and nothing it passes on runs
  as the member, whose own data it never reaches. `{:ok, {actor, subject}}`, or `{:error, why}`.
  """
  def passed(_acts_for, {_actor, subject}, _question) when not is_binary(subject), do: {:error, "A server says who it asks for too"}

  def passed(acts_for, {actor, subject} = said, question) do
    whose = User.owner(actor || subject) || "network"

    cond do
      Enum.any?(acts_for, &(&1 in [whose, "network"])) -> {:ok, said}
      question and acts_for != [] -> {:ok, {nil, subject}}
      true -> {:error, "Only a server acting for #{whose} says it asks for them"}
    end
  end

  defp by(_from, %{"link" => link}) when is_binary(link), do: {:ok, User.link(link)}

  defp by(_from, %{"as" => name}) when is_binary(name) do
    if Application.get_env(:one_core, :development, false),
      do: with(:ok <- User.named(name), do: {:ok, User.renamed("users/" <> name)}),
      else: {:error, "Acting as a user is for a network being built, and this one wasn't started as one"}
  end

  defp by(from, meta) do
    case User.device(from, meta) do
      nil -> {:error, :nobody, @nobody}
      device -> whose(device)
    end
  end

  defp whose(device) do
    case Hooks.whose(device) do
      nil -> {:error, :nobody, @nobody}
      {:error, why} ->
        why = "Couldn't check whose this device is, so nothing was done: #{why}. Try again."
        OneCore.Status.put(why, OneCore.Status.new(:unavailable, why, reason: "SIGN_IN_UNANSWERED"))
        {:error, why}
      who -> {:ok, who}
    end
  end

  # A server answers whoever it acts for, and the holder of a link that leads to them.
  defp here(by) do
    owner = User.owner(by)

    if owner == nil or OneCore.Servers.here?(owner),
      do: :ok,
      else: {:error, "This server doesn't act for #{owner}. The ones that do are the ones to ask."}
  end

  @doc """
  Whether a request by `by` runs for `subject`: themselves, or whoever the apps that validate `reach` say they're one
  of `relations` of. `:ok`, or where they're none, `{:error, why}` they aren't the first.
  """
  def acts(by, by, _relations), do: :ok

  def acts(by, subject, relations) do
    cond do
      not User.owner?(subject) ->
        {:error, "A request is for a user, a group or the network: users/<name>, groups/<name> or network"}

      User.link?(by) ->
        {:error, "A sharing link's holder asks for nobody else"}

      true ->
        Enum.reduce_while(relations, nil, fn relation, refused ->
          case Hooks.validate("reach", %{"who" => by, "relation" => relation, "artifact" => subject}, {by, subject}) do
            :ok -> {:halt, :ok}
            {:refuse, why} -> {:cont, refused || denied(why)}
          end
        end)
    end
  end

  # Who asks isn't one of who they ask for (`OneCore.Status`).
  defp denied(why) do
    OneCore.Status.put(why, OneCore.Status.new(:permission_denied, why, reason: "NOT_A_MEMBER"))
    {:error, why}
  end
end
