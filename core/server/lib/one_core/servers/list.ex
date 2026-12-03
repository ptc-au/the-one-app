defmodule OneCore.Servers.List do
  @moduledoc """
  A list of servers, as the bucket keeps it (`network/servers`): their keys, as JSON, in the order they came. What
  changes it is a plain function of what's there, which `OneCore.Bucket.update/2` runs again on what another wrote
  meanwhile, so two servers adding themselves at once are both on it (`core/server/checks/servers.exs`).
  """

  @doc "The list `keys`, `nil` where there's none yet, with `key` on it."
  def add(nil, key), do: JSON.encode!([key])

  def add(keys, key) do
    listed = JSON.decode!(keys)
    if key in listed, do: keys, else: JSON.encode!(listed ++ [key])
  end

  @doc "The list `keys` without `key`, or `{:error, why}` for the network's last server, which it keeps."
  def remove(nil, _key), do: nil

  def remove(keys, key) do
    case JSON.decode!(keys) do
      [^key] -> {:error, "The network keeps a server. Add another before this one goes."}
      listed -> if key in listed, do: JSON.encode!(listed -- [key]), else: keys
    end
  end
end
