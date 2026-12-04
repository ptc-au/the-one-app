defmodule Encryption.Edge do
  @moduledoc """
  The network's edge, which alone holds each encrypted artifact's keys: in its slot of the artifact's choice
  (`Encryption.chosen/1`), encrypted to the X-Wing key it published (`holders/0`), as a device that holds them hands
  them over. It hands them to a server for a call of the artifact's owner's, encrypted to that server, which holds them
  for that call alone (`keys/3`, `apps/encryption/edge/worker.ts`). It hands them for nobody's call too, and says so in
  the network's telemetry (`one.encryption.unproven`), until no server asks it that (expand, by `OneCore.Protocol`).
  """
  alias OneCore.{Artifact, Call, Edge, Server}
  require Logger

  @doc """
  The edge's key, as one that should hold every encrypted artifact's keys, once its X-Wing key is published where a
  server's is (`Encryption.x_wings/1`), signed by it, as a device checks; none in a network being built, with no edge.
  """
  def holders do
    case machine() do
      %{"edge" => edge} -> [edge]
      nil -> []
    end
  end

  @doc """
  An artifact's keys for this call, as the edge hands them to this server for it, from its slot: `{:edge, keys, epoch}`,
  held in the NIF and let go of with the call, or `:none` where it has no slot or won't.
  """
  def keys(%Call{} = call, %Artifact{} = artifact, keyed) do
    server = Server.key()

    with %{"edge" => edge} <- machine(),
         {%{"slots" => %{^edge => slot}, "epoch" => epoch}, _tag} <- Encryption.chosen(artifact),
         {:ok, own} <- Cipher.key(Server.key_file()),
         {:ok, x_wing} <- Cipher.x_wing(own),
         signed = (Call.client(call) || %{})["signed"],
         {:ok, %{"sealed" => sealed}} <- ask("open", %{keyed: keyed, slot: slot, x_wing: x_wing, signed: signed}),
         {:ok, keys} <- Cipher.open_keys(own, about(keyed, server), Base.decode64!(sealed)) do
      {:edge, {Cipher, keys}, epoch}
    else
      _ -> :none
    end
  end

  @doc """
  A secret a person typed, which their device encrypted to the edge (`sealed`, in base64), as the edge encrypts it
  again to this server for this call of theirs: `{:ok, sealed}`, in base64, or `:error`.
  """
  def secret(%Call{} = call, sealed) do
    with {:ok, own} <- Cipher.key(Server.key_file()),
         {:ok, x_wing} <- Cipher.x_wing(own),
         signed = (Call.client(call) || %{})["signed"],
         {:ok, %{"sealed" => sealed}} <- ask("secret", %{sealed: sealed, x_wing: x_wing, signed: signed, owner: call.subject}) do
      {:ok, sealed}
    else
      _ -> :error
    end
  end

  # What an artifact's keys are encrypted to a machine for (`cipher::for_server`).
  defp about(keyed, machine), do: "one/encryption/1/keys\n#{keyed}\n#{machine}"

  # The edge's key and the X-Wing key it published, asked once and published where a server's is, as a device reads it:
  # both are made from its own secret, which doesn't change.
  defp machine do
    with nil <- :persistent_term.get({__MODULE__, :machine}, nil),
         {:ok, %{"edge" => edge, "x_wing" => x_wing} = machine} <- ask("edge", %{}) do
      Encryption.published(edge, x_wing)
      :persistent_term.put({__MODULE__, :machine}, machine)
      machine
    else
      {:error, _why} -> nil
      machine -> machine
    end
  end

  # What this server asks of the encryption app's edge, signed with its key: `{:ok, answer}`, or `{:error, why}`.
  defp ask(what, body) do
    case Application.get_env(:one_core, :address) do
      nil ->
        {:error, "this network has no edge"}

      address ->
        path = "/encryption/keys/" <> what
        request = [method: :post, url: address <> path, body: JSON.encode!(body), headers: [{"content-type", "application/json"}], resend: false, decode_body: false]

        case Edge.ask!(request, path) do
          %{status: 200, body: answer} ->
            JSON.decode(answer)

          %{status: status, body: answer} ->
            Logger.warning("The edge didn't hand over keys (#{status}): #{answer}")
            {:error, status}
        end
    end
  end
end
