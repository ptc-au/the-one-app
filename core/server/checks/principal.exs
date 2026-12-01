# Who a call passed from server to server runs as, along every path: `elixir core/server/checks/principal.exs`.
#
# Alice is a member of the group x, Bob isn't. Four servers: Alice's own, x's, the network's and Bob's own, each
# acting for its owner. A call is a tool or a hook's question, for someone, asked by someone, and starts on any server:
# one whose owner a person asked (Alice for herself or for x, Bob for himself, x's server running a scheduled job), or
# one that lies and says anyone asked it. The lease of its subject's database is held by any server acting for them. A
# server passes a tool call to the lease's holder where it may (`OneCore.Call.forward_to/4`), and otherwise takes the
# lease and runs it itself (`Database`'s `taken_over`); the server it's passed to takes it as the real
# `OneCore.Servers.believed/3` says, and then checks whoever asked may ask for its subject (`acts/3`, here
# membership). Where it runs, it reaches what's its subject's and what's whoever asked's own (an app's code may reach
# either, a hook's too), and passes it on, as `OneCore.Call.reach/3` does, to each server acting for whoever's that is
# that this one doesn't. Of every path of up to 4 passes, and every holder:
# - Alice's own data is reached only for a call every server of which acts for her or the network, or that she asked
#   (`own data`): a group's server, or a stranger's, never gets a member's own data, however it lies;
# - a call Alice asked for x, run on x's server, of an app that reaches x's data, is never refused, for its hook
#   questions or where the lease is (`answered`).
# Main's (a question only believed from a server acting for whoever asked, and a call passed to the lease's holder as
# whoever asked by any server: the PTC Systems group's Home Screen and Systems Dashboard refused, 1 Dec), the code
# before (a group's server acting for its members), believing a server about whoever asked for a call for anyone it
# acts for, and a question kept as asked by whoever it said each violate one.
root = Path.expand("../../..", __DIR__)
Code.compiler_options(ignore_module_conflict: true)
Code.require_file("core/server/lib/one_core/user.ex", root)
Code.require_file("core/server/lib/one_core/servers.ex", root)
alias OneCore.Servers

alice = "users/alice"
bob = "users/bob"
group = "groups/x"
acts_for = %{own: [alice], group: [group], net: ["network"], bobs: [bob]}
servers = Map.keys(acts_for)
member? = fn who, of -> who == of or (who == alice and of == group) end

# Who a server that's asked runs a call as: `{:ok, {actor, subject}}`, or refused.
believed = fn from, said, question -> Servers.believed(acts_for[from], said, question) end
# Whether a server passes a tool call to the lease's holder, as `OneCore.Call.forward_to/4` decides.
sends = fn at, said -> match?({:ok, _}, Servers.believed(acts_for[at], said, false)) end
real = %{believed: believed, sends: sends}

# Main's: a question passed on with whoever asked is believed only from a server acting for them, and a call is passed
# to the lease's holder whoever asked.
main_believed = fn from, {actor, subject} = said, question ->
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
subject_wide = fn from, {_actor, subject} = said, question ->
  if Enum.any?(acts_for[from], &(&1 in [OneCore.User.owner(subject), "network"])), do: {:ok, said}, else: believed.(from, said, question)
end

# A question taken from any server as asked by whoever it says.
kept = fn from, said, question ->
  case believed.(from, said, question) do
    {:ok, {nil, _}} when question -> {:ok, said}
    taken -> taken
  end
end

rules = [
  {"as now", real, false},
  {"main: a question believed only from a server acting for whoever asked", %{real | believed: main_believed}, true},
  {"main: a call passed to the lease's holder whoever asked", %{real | sends: fn _at, _said -> true end}, true},
  {"before: a group's server acts for its members", %{real | believed: grouped}, true},
  {"mutant: a server believed about whoever asked for anyone it acts for", %{real | believed: subject_wide}, true},
  {"mutant: a question keeps whoever it says asked", %{real | believed: kept}, true}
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
# Alice's call for x is to an app that reaches x's data, as Systems Dashboard does: on x's server one that reached hers
# would be refused, as a group's server never gets it.
reaches = fn
  {nil, _subject}, true, _asked -> []
  {_actor, subject}, false, true -> [subject]
  {actor, subject}, _question, _asked -> Enum.uniq(Enum.reject([subject, actor], &is_nil/1))
end

acts? = fn s, whose -> Enum.any?(acts_for[s], &(&1 in [whose, "network"])) end

explore = fn rules ->
  # Passes a call on from `at` to `to`: refused, or walked on as the server asked takes it.
  pass = fn walk, at, to, principal, question, trusted, depth, path, asked, holder ->
    {_actor, subject} = principal
    path = path ++ [to]

    case rules.believed.(at, principal, question) do
      {:ok, {actor, ^subject} = taken} ->
        if actor == nil or member?.(actor, subject) or subject == "network",
          do: walk.(walk, to, taken, question, trusted, depth - 1, path, asked, holder)

      {:error, _} ->
        if asked, do: "answered: Alice's call for x was refused along #{Enum.join(path, " → ")}"
    end
  end

  # A call on `at`, as `principal`, `trusted` while every server it went through acts for Alice or the network or she
  # asked it: a tool goes where its subject's lease is, and then it reaches what it does, passing itself on; gives the
  # first violation, or nil.
  walk = fn walk, at, principal, question, trusted, depth, path, asked, holder ->
    {_actor, subject} = principal
    trusted = trusted and acts?.(at, alice)

    cond do
      not question and depth > 0 and acts?.(at, subject) and holder != at and acts?.(holder, subject) and rules.sends.(at, principal) ->
        pass.(walk, at, holder, principal, question, trusted, depth, path, asked, holder)

      true ->
        Enum.find_value(reaches.(principal, question, asked), fn whose ->
          cond do
            acts?.(at, whose) and whose == alice and not trusted ->
              "own data: #{alice}'s was reached on #{at}, along #{Enum.join(path, " → ")}"

            acts?.(at, whose) or depth == 0 ->
              nil

            true ->
              Enum.find_value(Enum.filter(servers, &acts?.(&1, whose)), &pass.(walk, at, &1, principal, question, trusted, depth, path, asked, holder))
          end
        end)
    end
  end

  runs =
    for {s, principal, question, honest} <- starts, holder <- servers, acts?.(holder, elem(principal, 1)) do
      asked = s == :group and principal == {alice, group}
      # A call Alice asked for x reaches x's server from hers, as the edge passes it on.
      path = if asked, do: [:own, :group], else: [s]
      trusted = acts?.(s, alice) or (honest and elem(principal, 0) in [alice, nil])
      {s, principal, question, trusted, path, asked, holder}
    end

  Enum.reduce_while(runs, 0, fn {s, principal, question, trusted, path, asked, holder}, count ->
    case walk.(walk, s, principal, question, trusted, 4, path, asked, holder) do
      nil -> {:cont, count + 1}
      why -> {:halt, {why, holder}}
    end
  end)
end

failed =
  for {name, rules, must_be_killed} <- rules do
    case {explore.(rules), must_be_killed} do
      {count, false} when is_integer(count) -> IO.puts("ok     #{name}: #{count} starts and holders, every path") && false
      {{why, holder}, true} -> IO.puts("ok     #{name}: killed as it must: #{why}, the lease on #{holder}") && false
      {count, true} when is_integer(count) -> IO.puts("BROKEN #{name}: it must be killed, and wasn't in #{count} runs") || true
      {{why, holder}, false} -> IO.puts("BROKEN #{name}: #{why}, the lease on #{holder}") || true
    end
  end

System.halt(if Enum.any?(failed), do: 1, else: 0)
