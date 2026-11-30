defmodule Telemetry.Blobs do
  @moduledoc """
  Which of an hour's blobs (`Telemetry.Store`'s moduledoc names them) hold each export once, as step functions: handed
  the names listed and what the rollups among them name, they say what a read takes, and what tidying lets go of.

  An export is in an hour's folder by itself until it's folded: `Telemetry.Store.prune/1` claims it for a fold, in
  Telemetry's database, which no other fold may then claim (`claim/4`), and writes the fold's whole rollup and a blob of
  each signal's exports, both named by the fold (`whole-<fold>-…`, `hour-<fold>-…`), before it removes the exports. So a
  fold's blobs hold what no other fold's do, a fold done twice writes the same blobs, or a second copy that's let go,
  and an export still there beside its fold's blobs is read from them.
  """
  @moduledoc pure: true

  @doc "Whether `name` is an export as a server or the edge kept it, not yet folded."
  def export?(name), do: not rollup?(name) and not hour?(name)

  @doc "Whether `name` is a rollup."
  def rollup?(name), do: extension(name) == ".rollup"

  @doc "Whether `name` is a fold's blob of its exports, `hour-<fold>-<bytes>.<signal>.gz`."
  def hour?(name), do: String.starts_with?(Path.basename(name), "hour-")

  @doc "Whether `name` is a rollup a read takes: a fold's whole, a piece, or a day's whole. One kept before pieces, `hour-…rollup`, isn't."
  def current?(name), do: rollup?(name) and not hour?(name)

  @doc "Whether `name` is a whole rollup, a fold's or a day's."
  def whole?(name), do: String.starts_with?(Path.basename(name), "whole-")

  @doc "The fold a fold's blob is of, or when a piece was made or an export kept, in nanoseconds since 1970."
  def at(name), do: ~r/^[a-z]+-/ |> Regex.replace(Path.basename(name), "") |> String.split("-") |> hd() |> String.to_integer()

  @doc "What a blob is of, `.traces`, `.metrics`, `.logs` or `.rollup`, whether or not it's gzipped."
  def extension(name), do: name |> String.replace_suffix(".gz", "") |> Path.extname()

  @doc """
  The rollups a read of an hour takes, of `rollups`, each `{name, exports}` with the names of the exports it holds:
  one whole of each fold, and each piece that holds none of theirs. Folds hold what no other does, and so do pieces,
  each what one look at the exports read (`Telemetry.Alerts`), so no export is in two that are taken.
  """
  def chosen(rollups) do
    wholes = rollups |> Enum.filter(&whole?(elem(&1, 0))) |> Enum.sort() |> Enum.uniq_by(&at(elem(&1, 0)))
    folded = MapSet.new(Enum.flat_map(wholes, &elem(&1, 1)))
    pieces = for {name, exports} = piece <- rollups, not whole?(name), not Enum.any?(exports, &MapSet.member?(folded, &1)), do: piece
    wholes ++ pieces
  end

  @doc "The exports of an hour's `names` that none of its `chosen` rollups holds, which a read rolls up itself."
  def unrolled(names, chosen) do
    held = MapSet.new(Enum.flat_map(chosen, &elem(&1, 1)))
    for name <- names, export?(name), not MapSet.member?(held, name), do: name
  end

  @doc """
  The blobs of an hour's `names` that hold its exports once, as a read of spans takes them: one of each fold's for each
  signal, and each export that no whole, `{name, exports}` among `wholes`, holds.
  """
  def exports(names, wholes) do
    folded = MapSet.new(for {_name, exports} <- chosen(wholes), export <- exports, do: export)
    hours = names |> Enum.filter(&(hour?(&1) and not rollup?(&1))) |> Enum.sort() |> Enum.uniq_by(&{at(&1), extension(&1)})
    hours ++ for(name <- names, export?(name), not MapSet.member?(folded, name), do: name)
  end

  @doc """
  What a fold may claim of an hour's `exports`: those `read` (by `Telemetry.Alerts`), or all of them where `late` (its
  hour is past what Alerts reads), less those `claimed` already, each `{name, fold}`, every export of a fold that holds
  any of them. Gives what it claims, and each fold's exports, its new one `fold`'s among them.
  """
  def claim(exports, read, claimed, fold, late) do
    held = Map.new(claimed)
    read = MapSet.new(read)
    taken = for name <- exports, not is_map_key(held, name), late or MapSet.member?(read, name), do: {name, fold}
    {Enum.map(taken, &elem(&1, 0)), Enum.group_by(claimed ++ taken, &elem(&1, 1), &elem(&1, 0))}
  end

  @doc """
  Whether a fold's blobs are in an hour's `names`: its whole, and one of each signal of its `exports`.
  """
  def folded?(names, fold, exports) do
    mine = for name <- names, at(name) == fold, do: {whole?(name), extension(name)}
    {true, ".rollup"} in mine and Enum.all?(Enum.uniq(Enum.map(exports, &extension/1)), &({false, &1} in mine))
  end

  @doc """
  What tidying lets go of in an hour, of its `rollups`, each `{name, exports}`, and its `names`: each piece whose exports
  are all folded, and every copy of a fold's blob after its first.
  """
  def spare(names, rollups) do
    wholes = Enum.filter(rollups, &whole?(elem(&1, 0)))
    folded = MapSet.new(for {_name, exports} <- wholes, export <- exports, do: export)
    pieces = for {name, exports} <- rollups, not whole?(name), Enum.all?(exports, &MapSet.member?(folded, &1)), do: name
    copies = names |> Enum.reject(&export?/1) |> Enum.filter(&(whole?(&1) or hour?(&1))) |> Enum.sort() |> Enum.group_by(&{at(&1), whole?(&1), extension(&1)})
    pieces ++ for({_fold, [_first | rest]} <- copies, name <- rest, do: name)
  end
end
