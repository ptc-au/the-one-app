defmodule Explore.Database do
  @moduledoc """
  An app's database for the model checker, as `d1.ts` is D1 for `explore.ts`: SQLite in memory (exqlite, which a check
  installs), answering as `Database` does, where a transaction is one step and is committed whole or, cut short, not at
  all (https://www.sqlite.org/lang_transaction.html). It's one database, so one transaction runs at a time, as one
  server holds a database's lease, and a transaction touches no blob.
  """
  # exqlite is an optional dependency, which a check that runs a database installs.
  @compile {:no_warn_undefined, Exqlite.Sqlite3}

  @doc "Empties it."
  def start do
    if :ets.whereis(__MODULE__) != :undefined, do: :ets.delete(__MODULE__)
    :ets.new(__MODULE__, [:named_table, :public])
    {:ok, db} = Exqlite.Sqlite3.open(":memory:")
    :ets.insert(__MODULE__, {:db, db})
  end

  @doc "What it holds, for `Explore.once/1` to put back (`restore/1`), or nil where there's none."
  def snapshot do
    with true <- :ets.whereis(__MODULE__) != :undefined,
         [{:db, db}] <- :ets.lookup(__MODULE__, :db),
         {:ok, data} <- Exqlite.Sqlite3.serialize(db) do
      data
    else
      _none -> nil
    end
  end

  @doc "Holds what `snapshot/0` gave, and nothing since."
  def restore(data), do: :ok = Exqlite.Sqlite3.deserialize(:ets.lookup_element(__MODULE__, :db, 2), data)

  @doc "Runs `fun` with the database in a transaction, after the statements of `schema` it hasn't run, as `Database.transaction/3`."
  def transaction(_call, schema, fun) do
    Explore.step("transaction", {:write, {__MODULE__}})
    [{:db, db}] = :ets.lookup(__MODULE__, :db)
    # A transaction whose process was stopped partway, through a link to one cut short, never ended: it's rolled back,
    # as SQLite does one whose connection closed.
    if Exqlite.Sqlite3.transaction_status(db) == {:ok, :transaction}, do: query(db, "rollback")
    [%{"user_version" => ran}] = query(db, "pragma user_version")
    for statement <- Enum.drop(schema, ran), do: query(db, statement)
    query(db, "pragma user_version = #{length(schema)}")
    query(db, "begin")

    try do
      result = fun.(db)
      query(db, "commit")
      result
    catch
      kind, why ->
        query(db, "rollback")
        :erlang.raise(kind, why, __STACKTRACE__)
    end
  end

  @doc "The rows `sql` gives, each a map by column, with no step, as `Database.query/3`; an invariant reads with `db` nil."
  def query(db, sql, values \\ []) do
    db = db || :ets.lookup_element(__MODULE__, :db, 2)
    {:ok, statement} = Exqlite.Sqlite3.prepare(db, sql)
    :ok = Exqlite.Sqlite3.bind(statement, values)
    {:ok, columns} = Exqlite.Sqlite3.columns(db, statement)
    {:ok, rows} = Exqlite.Sqlite3.fetch_all(db, statement)
    Exqlite.Sqlite3.release(db, statement)
    for row <- rows, do: Map.new(Enum.zip(columns, row))
  end
end
