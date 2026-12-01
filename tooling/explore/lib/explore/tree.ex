defmodule Explore.Tree do
  @moduledoc """
  The interleavings a scenario's runs took and those still to run, as dynamic partial-order reduction with source sets
  keeps them (Abdulla, Aronis, Jonsson and Sagonas, "Source Sets: A Foundation for Optimal Dynamic Partial Order
  Reduction", JACM 2017, Algorithm 1, which Concuerror runs): a node for each choice a run made, with the moves it
  could take there, those tried there, the steps whose moves must be tried there (its source set) and the moves asleep
  there.

  A run goes on with the first move that isn't asleep, and says its races (`Explore`): two steps that touch, where the
  second could have gone first. For each, one of the steps that could begin an interleaving with the second, first,
  joins the source set at the first's choice, unless one is there already; so of each set of interleavings that differ
  only in steps that don't touch, one is run, rather than every interleaving of 15 reads at once. A step's moves (it
  goes, or the environment cuts it short, loses it, holds it up or sends it twice) are tried together. Each move tried
  at a choice sleeps in the choices after it until a move that touches it goes, as its own tries cover the interleavings
  it would begin (Godefroid's sleep sets); a step some of whose moves sleep and some don't has those that don't tried
  where it is.

  Runs may be made at once, in any order (`Explore.Workers`): the deepest choice with a move to try goes first, as
  depth first does, and a move tried at a choice sleeps in those handed out after it.

  A scenario that bounds its preemptions (`preemptions`) has no move sleep, since two interleavings that end the same
  may preempt a different number of times, and each race asks for its step where the bound may let it go too
  (`Explore`).
  """

  defstruct bounded: false, started: false, nodes: %{}, open: :gb_sets.empty(), made: 0

  @doc "A tree with nothing run yet; `bounded` where the scenario bounds its preemptions, so no move sleeps."
  def new(bounded), do: %__MODULE__{bounded: bounded}

  @doc """
  The next run, `{tree, job}`, its prefix of picks to replay (each `{index, traced}`) and the moves asleep after it, or
  nil where none is left to run but those under way.
  """
  def take(%{started: false} = tree), do: {%{tree | started: true}, %{node: nil, prefix: [], sleep: []}}

  def take(tree) do
    if :gb_sets.is_empty(tree.open) do
      nil
    else
      {_depth, id} = :gb_sets.smallest(tree.open)
      node = tree.nodes[id]
      [{index, move} | left] = pending(node)
      tried = for move <- node.moves, move.traced in node.tried, do: move
      sleep = if tree.bounded, do: [], else: for(asleep <- node.sleep ++ tried, Explore.independent?(asleep, move), do: asleep)
      nodes = Map.put(tree.nodes, id, %{node | tried: MapSet.put(node.tried, move.traced)})
      path = path(nodes, id)
      nodes = Enum.reduce(path, nodes, fn on, nodes -> update_in(nodes[on].flying, &(&1 + 1)) end)
      prefix = for(on <- tl(path), do: nodes[on].pick) ++ [{index, move.traced}]
      open = if left == [], do: :gb_sets.delete({-node.depth, id}, tree.open), else: tree.open
      {%{tree | nodes: nodes, open: open}, %{node: id, prefix: prefix, sleep: sleep}}
    end
  end

  @doc "Takes in what `job`'s run found: the choices it made after its prefix, and its races."
  def put(tree, job, ran) do
    {tree, made} =
      ran.states
      |> Enum.reduce({tree, {job.node, List.last(job.prefix), []}}, fn state, {tree, {parent, pick, made}} ->
        {index, traced} = state.took
        id = tree.made
        depth = if parent, do: tree.nodes[parent].depth + 1, else: 0
        asleep = MapSet.new(state.sleep, & &1.traced)
        # A step some of whose moves sleep here and some don't has those that don't tried here.
        halves = for move <- state.moves, move.traced not in asleep, Enum.any?(state.moves, &(&1.key == move.key and &1.traced in asleep)), into: MapSet.new(), do: move.key
        source = MapSet.put(halves, Enum.at(state.moves, index).key)

        node = %{
          parent: parent,
          pick: pick,
          depth: depth,
          moves: state.moves,
          sleep: state.sleep,
          asleep: asleep,
          tried: MapSet.new([traced]),
          source: source,
          children: %{},
          flying: 0
        }

        nodes = tree.nodes
        nodes = if parent, do: update_in(nodes[parent].children, &Map.put(&1, elem(pick, 1), id)), else: nodes
        {opened(%{tree | nodes: Map.put(nodes, id, node), made: id + 1}, id), {id, {index, traced}, [id | made]}}
      end)
      |> then(fn {tree, {_parent, _pick, made}} -> {tree, Enum.reverse(made)} end)

    path = List.to_tuple(if(job.node, do: path(tree.nodes, job.node), else: []) ++ made)
    tree = Enum.reduce(ran.races, tree, fn {at, steps}, tree -> raced(tree, elem(path, at), steps) end)
    nodes = if job.node, do: Enum.reduce(path(tree.nodes, job.node), tree.nodes, fn on, nodes -> update_in(nodes[on].flying, &(&1 - 1)) end), else: tree.nodes
    pruned(%{tree | nodes: nodes}, if(tuple_size(path) > 0, do: elem(path, tuple_size(path) - 1)))
  end

  # A race asks that one of `steps` go first at the choice `id`, unless one is in its source set already. Should one not
  # be among its moves, as no step caused the step that would begin it, every step there is tried. Under a bound, a race
  # asks for one step there (`{:step, key}`), which the bound may keep from going there, or for every step (`:all`).
  defp raced(tree, id, wanted) do
    node = tree.nodes[id]
    there = MapSet.new(node.moves, & &1.key)

    more =
      case wanted do
        :all -> there
        {:step, key} -> MapSet.intersection(there, MapSet.new([key]))
        steps -> if Enum.any?(steps, &(&1 in node.source)), do: MapSet.new(), else: if(Enum.all?(steps, &(&1 in there)), do: MapSet.new([hd(steps)]), else: there)
      end

    if MapSet.subset?(more, node.source),
      do: tree,
      else: opened(%{tree | nodes: Map.put(tree.nodes, id, %{node | source: MapSet.union(node.source, more)})}, id)
  end

  defp opened(tree, id) do
    node = tree.nodes[id]
    if pending(node) == [], do: tree, else: %{tree | open: :gb_sets.add({-node.depth, id}, tree.open)}
  end

  # The moves still to try at a node, each with its index, a step's together.
  defp pending(node) do
    node.moves
    |> Enum.with_index()
    |> Enum.filter(fn {move, _index} -> move.key in node.source and move.traced not in node.asleep and move.traced not in node.tried end)
    |> Enum.group_by(&elem(&1, 0).key)
    |> Map.values()
    |> Enum.sort_by(&elem(hd(&1), 1))
    |> Enum.concat()
    |> Enum.map(fn {move, index} -> {index, move} end)
  end

  # Forgets the choices from `id` up that nothing is left to run under: no run will come back through them.
  defp pruned(tree, nil), do: tree

  defp pruned(tree, id) do
    node = tree.nodes[id]

    if node.flying == 0 and node.children == %{} and pending(node) == [] do
      nodes = Map.delete(tree.nodes, id)
      nodes = if node.parent, do: update_in(nodes[node.parent].children, &Map.delete(&1, elem(node.pick, 1))), else: nodes
      pruned(%{tree | nodes: nodes}, node.parent)
    else
      tree
    end
  end

  defp path(nodes, id, below \\ [])
  defp path(_nodes, nil, below), do: below
  defp path(nodes, id, below), do: path(nodes, nodes[id].parent, [id | below])
end
