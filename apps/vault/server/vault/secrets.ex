defmodule Vault.Secrets do
  @moduledoc """
  An item's secret fields are kept sealed to the network's edge, with the websites each is for, and only the edge opens
  one (`apps/vault/edge/secrets.ts`): for a call its owner's device signed, which a call carries (`signed/1`), or what
  one of them granted in Sign In & Security. So a server holds no secret of anyone's, and asks the edge to do what
  needs one: a web request with it filled in (`fetch/4`), a token request (`token/5`), a JSON Web Token (`jwt/4`), or
  it sealed to a device (`open/4`). A secret field is kept as `sealed`, with its `length` and the first 8 hex of its
  SHA-256, which tell a value from another without it. One kept as its `value`, from before, is sealed as it's next
  read (`Vault.Store.record/2`).
  """
  alias OneCore.{Call, Edge}

  defmodule Unproven do
    @moduledoc "What the edge refused to open a secret for: no call its person's device signed, and no grant of theirs. Its message says why."
    defexception [:message]
  end

  @doc "What the call that asks shows of its person's asking: what their device signed, which the edge checks."
  def signed(%Call{} = call), do: (Call.client(call) || %{})["signed"]

  @doc """
  Asks the Vault's edge for `what` (`fetch`, `token`, `jwt`, `open`, `seal`) with `body`, signed with this server's
  key, and gives its answer. What it refuses is raised in its words, which never hold a secret.
  """
  def ask!(what, body) do
    address = Application.get_env(:one_core, :address) || raise "The Vault keeps its secrets at the network's edge, and this network has none."
    path = "/vault/secrets/" <> what
    # A network being built has its outside services emulated (`tooling/network.ex`), which its edge alone believes.
    # A nonce of its own, which the edge spends once, so whoever sees the request can't send it again.
    nonce = Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)

    json =
      body
      |> Map.put(:nonce, nonce)
      |> Map.merge(if(outside = Application.get_env(:one_core, :outside), do: %{outside: outside}, else: %{}))
      |> JSON.encode!()

    case Edge.ask!([method: :post, url: address <> path, body: json, headers: [{"content-type", "application/json"}], resend: false, decode_body: false], path) do
      %{status: 200, body: answer} -> JSON.decode!(answer)
      %{status: 422, body: answer} ->
        answer = JSON.decode!(answer)
        if answer["unproven"], do: raise(Unproven, answer["unproven"]), else: raise(Call.Refused, answer["error"])

      %{status: status} -> raise "The network's edge couldn't do that with the Vault's secrets (#{status})."
    end
  end

  @doc "A secret field as it's kept: sealed to the edge, with what tells its value from another, as the edge gives it."
  def field(name, %{"sealed" => sealed, "length" => length, "sha256" => sha256}),
    do: %{"name" => name, "secret" => true, "sealed" => sealed, "length" => length, "sha256" => sha256}

  @doc """
  Each of `values` (by field), sealed to the edge for the item `artifact` and the websites `hosts`, in one ask: one
  given as `:random_key` is an AES-256 key the edge makes, which no server holds (`crypted/6`).
  """
  def sealed(_artifact, values, _hosts) when values == %{}, do: %{}

  def sealed(artifact, values, hosts) do
    fields = Map.new(values, fn {field, :random_key} -> {field, %{random: 32}}; {field, value} -> {field, %{value: value}} end)
    ask!("seal", %{artifact: artifact, fields: fields, hosts: hosts})["sealed"]
  end

  @doc "Each of an item's sealed fields, sealed again for the websites `hosts`, as its person adds one: for `call`, which their device signed."
  def resealed(call, artifact, fields, hosts) do
    sealed = for %{"sealed" => sealed, "name" => name} <- fields, into: %{}, do: {name, %{sealed: sealed}}

    if sealed == %{},
      do: %{},
      else: ask!("seal", %{artifact: artifact, fields: sealed, hosts: hosts, signed: signed(call)})["sealed"]
  end

  @doc "An item's fields as the edge takes them: a secret one sealed, and one that isn't, or is kept from before, as it is."
  def given(item) do
    Map.new(item["fields"], fn
      %{"name" => name, "sealed" => sealed} -> {name, %{sealed: sealed}}
      %{"name" => name, "value" => value, "secret" => true} -> {name, %{value: value, secret: true, hosts: Vault.Items.sites(item)}}
      %{"name" => name, "value" => value} -> {name, %{value: value}}
    end)
  end

  @doc """
  A web request (`Vault.Fetch`'s) with the item's fields filled in, made by the edge, for `call`: `%{status, headers,
  body, unproven}`, with any secret blotted out of what the site said, and why the edge opened a secret for nobody's
  asking, where it did (`unproven/1`).
  """
  def fetch(call, artifact, item, request) do
    request = Map.new(request, fn {key, value} -> {key, value} end)
    request = if bytes = request[:bytes], do: request |> Map.delete(:bytes) |> Map.put(:body_base64, Base.encode64(bytes)), else: request
    answer = ask!("fetch", %{artifact: artifact, fields: given(item), request: Map.reject(request, &match?({_, nil}, &1)), signed: signed(call)})
    body = if answer["body_base64"], do: Base.decode64!(answer["body_base64"]), else: answer["body"]
    %{status: answer["status"], headers: answer["headers"], body: body, unproven: answer["unproven"]}
  end

  @doc """
  An OAuth token request to `url` with `form`, and the item's fields named in `secret` (a refresh token, a client
  secret) filled in by the edge, which seals the tokens it gives for `hosts`. Gives `{:ok, tokens}`, the tokens as
  `field/3` keeps them under `"sealed"`, or `{:error, why}`.
  """
  def token(call, artifact, url, form, secret, hosts) do
    answer = ask!("token", %{artifact: artifact, url: url, form: form, secret: secret, hosts: hosts, signed: signed(call)})

    if answer["status"] == 200,
      do: {:ok, answer},
      else: {:error, answer["error"], answer["status"]}
  end

  @doc "A JSON Web Token with `claims`, signed with RS256 by the item's field `field`, a private key, by the edge: `%{jwt, unproven}`."
  def jwt(call, artifact, %{"name" => field, "sealed" => sealed}, claims) do
    answer = ask!("jwt", %{artifact: artifact, field: field, sealed: sealed, claims: claims, signed: signed(call)})
    %{jwt: answer["jwt"], unproven: answer["unproven"]}
  end

  def jwt(_call, _artifact, %{"name" => field}, _claims), do: raise(Call.Refused, "#{field} isn't sealed to the edge yet. Look at it in the Vault, then try again.")

  @doc """
  A field's value: sealed by the edge to the device `{device, x_wing, about}`, which alone opens it, or, with `nil`, the
  value itself, for a trusted app's own code that runs a command with it, which the edge says it gave: `{that,
  unproven}`.
  """
  def open(call, artifact, %{"name" => field} = kept, to) do
    case kept do
      %{"sealed" => sealed} ->
        to = to && %{device: elem(to, 0), x_wing: elem(to, 1), about: elem(to, 2)}
        answer = ask!("open", Map.reject(%{artifact: artifact, field: field, sealed: sealed, to: to, signed: signed(call)}, &match?({_, nil}, &1)))
        {answer["sealed"] || answer["value"], answer["unproven"]}

      %{"value" => value} when to == nil ->
        {value, nil}

      %{"value" => value} ->
        {device, x_wing, about} = to
        {:ok, sealed} = OneCore.Iroh.seal(device, x_wing, about, value)
        {Base.encode64(sealed), nil}
    end
  end

  @doc """
  `data` encrypted (`"encrypt"`) or opened (`"decrypt"`) with AES-256-GCM by the edge, with the item's field `field` as
  its key and bound to `aad`, for `call`: `{data, unproven}`. What's encrypted is its 12-byte IV, its 16-byte tag, then it.
  """
  def crypted(call, artifact, what, %{"name" => field} = kept, data, aad) when what in ["encrypt", "decrypt"] do
    key = if kept["sealed"], do: %{sealed: kept["sealed"]}, else: %{value: kept["value"], secret: true, hosts: []}
    answer = ask!(what, %{artifact: artifact, field: field, key: key, data: Base.encode64(data), aad: aad, signed: signed(call)})
    {Base.decode64!(answer["data"]), answer["unproven"]}
  end

  @doc "The first 8 hex of a value's SHA-256, to tell it from another, never the value."
  def sha256(value), do: :sha256 |> :crypto.hash(value) |> Base.encode16(case: :lower) |> binary_part(0, 8)
end
