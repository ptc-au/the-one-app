# Database

A SQLite database you can open, share and query.

**Adds:** `database`

| Tool | What it does |
|---|---|
| `database_query` | Run a read-only SQL query. Returns up to 1000 rows. Put values in params, not in the SQL. |
| `database_exec` | Run one SQL statement that changes data or tables. Put values in params, not in the SQL. |
| `database_tables` | List the tables and views, with how many rows each has. |
| `database_schema` | Show one table's columns, indexes and foreign keys. |
| `database_snapshot` | Save a copy of the whole database. |

- `database_query` can't change data: Core opens the file read-only.
- `inspect` is the method behind the table view.
