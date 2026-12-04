defmodule Vault.Fetch do
  @moduledoc """
  Where a secret may go: a web request with an item's fields filled in is made by the edge, only to one of the sites
  each secret was sealed for (`apps/vault/edge/secrets.ts`). This says what a site is, as both name it.
  """

  @doc """
  Whether a request to `url` goes to one of `hosts`: its site's name, its host with the port if it isn't its scheme's
  own, and no user before it (`user@`), which would name someone at a site rather than where it goes.
  """
  def to?(url, hosts) do
    uri = URI.parse(url)
    uri.userinfo == nil and site!(uri) in hosts
  end

  @doc false
  # A site as it's named: its host, with its port if that isn't its scheme's own. What's sent travels encrypted.
  def site!(%URI{scheme: "https", host: host, port: port}) when is_binary(host), do: if(port == 443, do: host, else: "#{host}:#{port}")
  def site!(%URI{host: host}) when is_binary(host), do: raise(OneCore.Call.Refused, "A request goes to an https address.")
  def site!(_uri), do: raise(OneCore.Call.Refused, "That isn't a web address.")
end
