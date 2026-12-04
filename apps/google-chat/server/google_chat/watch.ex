defmodule GoogleChat.Watch do
  @moduledoc """
  What Google should hold of a space beside what it does, and the step that brings them together: a plain function,
  with no I/O, which `GoogleChat` runs.

  While a person watches a space, Google should hold one active subscription of it as their account, sending to the
  network's Pub/Sub topic; once they don't, none: the Chat App's step (`GoogleChatApp.Watch`), with one watcher.
  Nothing at Google stops two being made at once (`workspace-events-create`,
  `apps/agent-board-google-chat/server/checks/assumptions.exs`), so which is kept is the same whoever decides: the first by name.

  Checked in every interleaving, with servers racing, a server stopping and an answer lost:
  `apps/google-chat/server/checks/watch.exs`.
  """

  @doc """
  The step for a space, given whether its person watches it, the subscriptions Google holds of it (each `%{subscription,
  expire_time, state, topic}`), the network's topic and the time: `%{delete: names, keep: held or nil, then: then}`. Each
  of `delete` goes; then, where `then` is `:create`, one is made, where `:renew`, `keep` is renewed, as it ends within
  two hours, and where `:none`, nothing more.
  """
  def next(false, held, _topic, _now), do: %{delete: names(held), keep: nil, then: :none}

  def next(true, held, topic, now) do
    {usable, other} = Enum.split_with(held, &(&1.state == "ACTIVE" and &1.topic == topic and not ends_by?(&1.expire_time, now)))

    case Enum.sort_by(usable, & &1.subscription) do
      [] -> %{delete: names(other), keep: nil, then: :create}
      [kept | extra] -> %{delete: names(other ++ extra), keep: kept, then: if(ends_by?(kept.expire_time, DateTime.add(now, 2 * 3600)), do: :renew, else: :none)}
    end
  end

  defp names(held), do: Enum.map(held, & &1.subscription)

  # Whether a subscription ends by `time`. One whose time can't be read is taken to: Google ends it at four hours
  # whatever it said.
  defp ends_by?(expire_time, time) do
    case is_binary(expire_time) && DateTime.from_iso8601(expire_time) do
      {:ok, expires, _offset} -> DateTime.compare(expires, time) != :gt
      _unread -> true
    end
  end
end
