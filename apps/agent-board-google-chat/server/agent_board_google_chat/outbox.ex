defmodule AgentBoardGoogleChat.Outbox do
  @moduledoc """
  What Google Chat should hold of an Agent Board message, beside what it does, and the one step that brings them closer:
  plain functions of the outbox's row, with no I/O, which `AgentBoardGoogleChat` runs.

  A row stays in the outbox until Chat holds what Agent Board says: its text (`text`, of which Chat holds the first part as
  `sent`), or nothing once Agent Board deleted it (`deleted`). A send of one part says the same request ID every time it's
  tried (`request_id/2`), so Google makes it once however often it's sent (`chat-create-request-id`,
  `checks/assumptions.exs`). A row a send was ever tried for (`tried`) may be in Chat though its answer never came.

  Checked in every interleaving, with a server stopping and an answer lost: `apps/agent-board-google-chat/server/checks/outbox.exs`.
  """

  # Google Chat's limit on a message's text, in characters.
  @limit 4096

  @doc """
  The next step for `row`, given the message's `link` in Chat (`%{name, extras}`, or nil) and, for a reply, its
  thread's `root` (`{:thread, name}`, `{:wait, at}` while the thread's first message is on its way, or `:failed`):

  - `{:create, parts, thread}` sends each part, the first in `thread` (a new one where nil), the rest after it;
  - `{:edit, name, text}` has the first part say `text`;
  - `{:delete, names}` deletes them;
  - `{:wait, at}`, `{:fail, why}`, `:drop` (nothing of it is in Chat, and nothing need be) and `:done`.

  A deleted row a send was tried for, and isn't linked, is sent again as it was first: Google answers with the one it
  made, or makes it, and the next step deletes it.
  """
  def next(%{deleted: true, tried: false}, nil, _root), do: :drop
  def next(%{deleted: true}, nil, :failed), do: :drop
  def next(%{deleted: true}, link, _root) when link != nil, do: {:delete, [link.name | link.extras]}

  def next(%{text: text, sent: sent}, link, _root) when link != nil do
    [first | _] = split(text)
    if first == sent, do: :done, else: {:edit, link.name, first}
  end

  def next(%{id: id, root: id, text: text}, nil, _root), do: {:create, split(text), nil}
  def next(%{text: text}, nil, {:thread, thread}), do: {:create, split(text), thread}
  def next(_row, nil, {:wait, at}), do: {:wait, at}
  def next(_row, nil, :failed), do: {:fail, "The thread's first message couldn't be sent to Google Chat."}

  @doc """
  The request ID of a message's part `n`: the same every time it's tried, so Google makes it once.
  """
  def request_id(id, n), do: "#{id}-#{n}"

  @doc "Splits `text` over Google Chat's limit, on a newline or a space where there's one in its second half."
  def split(text) do
    if String.length(text) <= @limit do
      [text]
    else
      head = String.slice(text, 0, @limit)
      cut = Enum.find([last(head, "\n"), last(head, " ")], @limit, &(&1 != nil and &1 >= div(@limit, 2)))
      chunk = text |> String.slice(0, cut) |> String.trim_trailing()

      case text |> String.slice(cut..-1//1) |> String.trim_leading() do
        "" -> [chunk]
        rest -> [chunk | split(rest)]
      end
    end
  end

  defp last(text, needle) do
    case :binary.matches(text, needle) do
      [] -> nil
      matches -> text |> binary_part(0, elem(List.last(matches), 0)) |> String.length()
    end
  end
end
