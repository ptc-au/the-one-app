# Who a call passed from server to server runs as, along every path: `elixir core/server/checks/principal.exs`.
#
# Alice is a member of the group x, Bob isn't. Four servers: Alice's own, x's, the network's and Bob's own, each
# acting for its owner. A call is a tool or a hook's question, for someone, asked by someone, and starts on any server:
# one whose owner a person asked (Alice for herself or for x, Bob for himself, x's server running a scheduled job), or
# one that lies and says anyone asked it. The server it's passed to takes it as the real
# `OneCore.Mcp.Principal.passed/3` says, and then checks whoever asked may ask for its subject (`acts/3`, here
# membership). Where it runs, it reaches what's its subject's and what's whoever asked's own (an app's code may reach
# either, a hook's too), and passes it on, as `OneCore.Call.reach/3` does, to each server acting for whoever's that is
# that this one doesn't. Of every path of up to 4 passes:
# - Alice's own data is reached only for a call every server of which acts for her or the network, or that she asked
#   (`own data`): a group's server, or a stranger's, never gets a member's own data, however it lies;
# - a call Alice asked for x, run on x's server, is never refused for its hook questions, wherever they're passed
#   (`answered`).
# Main's (a question only believed from a server acting for whoever asked: the PTC Systems group's Home Screen and
# Systems Dashboard refused, 1 Dec), the code before (a group's server acting for its members), believing a server
# about whoever asked for a call for anyone it acts for, and a question kept as asked by whoever it said each violate
# one.
root = Path.expand("../../..", __DIR__)
Code.compiler_options(ignore_module_conflict: true)
Code.require_file("core/server/lib/one_core/user.ex", root)
Code.require_file("core/server/lib/one_core/mcp/principal.ex", root)
alias OneCore.Mcp.Principal

alice = "users/alice"
bob = "users/bob"
group = "groups/x"
acts_for = %{own: [alice], group: [group], net: ["network"], bobs: [bob]}
servers = Map.keys(acts_for)
member? = fn who, of -> who == of or (who == alice and of == group) end

# Who a server that's asked runs a call as: `{:ok, {actor, subject}}`, or refused.
real = fn from, said, question -> Principal.passed(acts_for[from], said, question) end

# Main's: a question passed on with whoever asked is believed only from a server acting for them.
main = fn from, {actor, subject} = said, question ->
  whose = OneCore.User.owner(actor || subject) || "network"

  cond do
    Enum.any?(acts_for[from], &(&1 in [whose, "network"])) -> {:ok, said}
    question and actor == nil and acts_for[from] != [] -> {:ok, said}
    true -> {:error, "refused"}
  end
end

# Before 1 Dec: a group's server acted for its members too.
grouped = fn from, {actor, subject} = said, _question ->
  whose = OneCore.User.owner(actor || subject) || "network"
  if Enum.any?(acts_for[from], &(&1 in [whose, "network"] or member?.(whose, &1))), do: {:ok, said}, else: {:error, "refused"}
end

# A server believed about whoever asked for a call for anyone it acts for.
subject_wide = fn from, {actor, subject} = said, question ->
  if Enum.any?(acts_for[from], &(&1 in [OneCore.User.owner(subject), "network"])), do: {:ok, said}, else: real.(from, said, question)
end

# A question taken from any server as asked by whoever it says.
kept = fn from, said, question ->
  case real.(from, said, question) do
    {:ok, {nil, _}} when question -> {:ok, said}
    taken -> taken
  end
end

rules = [
  {"as now", real, false},
  {"main: a question believed only from a server acting for whoever asked", main, true},
  {"before: a group's server acts for its members", grouped, true},
  {"mutant: a server believed about whoever asked for anyone it acts for", subject_wide, true},
  {"mutant: a question keeps whoever it says asked", kept, true}
]

# Where a call starts: on a server, as `{actor, subject}`, a tool or a question, and whether a person truly asked it
# there (`honest`), or the server lies. Scheduled jobs are asked by nobody.
starts =
  for s <- servers,
      actor <- [nil, alice, bob],
      subject <- [alice, bob, group, "network"],
      question <- [false, true],
      actor == nil or member?.(actor, subject) or subject == "network" do
    honest =
      case {s, actor} do
        {:own, a} -> a == alice and subject in [alice, group, "network"]
        {:bobs, a} -> a == bob and subject in [bob, "network"]
        {:group, nil} -> subject == group
        {:net, nil} -> true
        _ -> false
      end

    {s, {actor, subject}, question, honest}
  end

# Whoever's data a call running as `{actor, subject}` reaches: its subject's, and whoever asked's own. A question
# asked by nobody gives its asker only its hook's verdict, which is the same whoever asked (`OneCore.Hooks` keeps a
# validate's answer by what it's about, not by who asked), as any of the network's servers may ask one.
reaches = fn
  {nil, _subject}, true -> []
  {actor, subject}, _question -> Enum.uniq(Enum.reject([subject, actor], &is_nil/1))
end
acts? = fn s, whose -> Enum.any?(acts_for[s], &(&1 in [whose, "network"])) end

explore = fn passed ->
  # A call on `at`, as `principal`, `trusted` while every server it went through acts for Alice or the network or she
  # asked it, passes itself on; gives the first violation, or nil.
  walk = fn walk, at, principal, question, trusted, depth, path, asked ->
    {_actor, subject} = principal
    trusted = trusted and acts?.(at, alice)

    Enum.find_value(reaches.(principal, question), fn whose ->
      cond do
        acts?.(at, whose) and whose == alice and not trusted ->
          "own data: #{alice}'s was reached on #{at}, along #{Enum.join(path, " → ")}"

        acts?.(at, whose) or depth == 0 ->
          nil

        true ->
          Enum.find_value(Enum.filter(servers, &acts?.(&1, whose)), fn to ->
            path = path ++ [to]

            case passed.(at, principal, question) do
              {:ok, {actor, ^subject} = taken} ->
                if actor == nil or member?.(actor, subject) or subject == "network",
                  do: walk.(walk, to, taken, question, trusted, depth - 1, path, asked),
                  else: nil

              {:error, _} ->
                if asked and question, do: "answered: Alice's call for x was refused along #{Enum.join(path, " → ")}"
            end
          end)
      end
    end)
  end

  Enum.reduce_while(starts, 0, fn {s, principal, question, honest}, count ->
    asked = s == :group and principal == {alice, group}
    # A call Alice asked for x reaches x's server from hers, as the edge passes it on.
    {s, path} = if asked, do: {:group, [:own, :group]}, else: {s, [s]}
    trusted = acts?.(s, alice) or (honest and elem(principal, 0) in [alice, nil])

    case walk.(walk, s, principal, question, trusted, 4, path, asked) do
      nil -> {:cont, count + 1}
      why -> {:halt, {why, count}}
    end
  end)
end

failed =
  for {name, passed, must_be_killed} <- rules do
    case {explore.(passed), must_be_killed} do
      {count, false} when is_integer(count) -> IO.puts("ok     #{name}: #{count} starts, every path") && false
      {{why, _}, true} -> IO.puts("ok     #{name}: killed as it must: #{why}") && false
      {count, true} when is_integer(count) -> IO.puts("BROKEN #{name}: it must be killed, and wasn't") || true
      {{why, _}, false} -> IO.puts("BROKEN #{name}: #{why}") || true
    end
  end

System.halt(if Enum.any?(failed), do: 1, else: 0)
