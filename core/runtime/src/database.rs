//! Each app's SQLite, in memory, for a host that keeps the databases its apps' `env.DB` runs on (`Device::databases`):
//! the demo's, where nothing is kept past the program. Each subject (a person, a group, the network) has its own, as on
//! a server.
use anyhow::{Context, Result};
use rusqlite::types::{Value as Sql, ValueRef};
use rusqlite::{Connection, params_from_iter};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Default)]
pub struct Databases {
    /// The migrations each app declares, which a subject's database runs when it's first used.
    migrations: Mutex<HashMap<String, Vec<String>>>,
    by_subject: Mutex<HashMap<(String, String), Connection>>,
}

impl Databases {
    fn with<T>(&self, app: &str, subject: Option<&str>, run: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let key = (app.to_owned(), subject.unwrap_or("network").to_owned());
        let mut by_subject = self.by_subject.lock().expect("no query panics");
        if !by_subject.contains_key(&key) {
            let db = Connection::open_in_memory().context("an in-memory database opens")?;
            let migrations = self.migrations.lock().expect("no query panics").get(app).cloned().unwrap_or_default();
            for migration in &migrations {
                db.execute_batch(migration).with_context(|| format!("{app}'s migration {migration:?}"))?;
            }
            by_subject.insert(key.clone(), db);
        }
        run(&by_subject[&key])
    }

    /// The migrations `app` declares, which run once each, in order, on each subject's database.
    pub fn declare(&self, app: &str, migrations: Vec<String>) {
        self.migrations.lock().expect("no query panics").insert(app.to_owned(), migrations);
    }

    /// A Durable Object's `sql.exec`: its rows as objects by column name, and how many it wrote. A `reading` call
    /// (a query) is refused anything that writes.
    pub fn exec(&self, app: &str, subject: Option<&str>, query: &str, bindings: &Value, reading: bool) -> Result<Value> {
        self.with(app, subject, |db| {
            let mut statement = db.prepare(query)?;
            if reading && !statement.readonly() {
                anyhow::bail!("A query only reads: this writes.");
            }
            let params = bindings.as_array().context("bindings are an array")?.iter().map(sql).collect::<Result<Vec<_>>>()?;
            if statement.column_count() == 0 {
                let written = statement.execute(params_from_iter(params))?;
                return Ok(json!({ "rows": [], "written": written }));
            }
            let names: Vec<String> = statement.column_names().into_iter().map(str::to_owned).collect();
            let mut rows = statement.query(params_from_iter(params))?;
            let mut out = Vec::new();
            while let Some(row) = rows.next()? {
                let mut object = Map::new();
                for (at, name) in names.iter().enumerate() {
                    object.insert(name.clone(), json_of(row.get_ref(at)?)?);
                }
                out.push(Value::Object(object));
            }
            Ok(json!({ "rows": out, "written": 0 }))
        })
    }
}

fn sql(value: &Value) -> Result<Sql> {
    Ok(match value {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(*b as i64),
        Value::Number(n) => n.as_i64().map(Sql::Integer).unwrap_or_else(|| Sql::Real(n.as_f64().unwrap_or_default())),
        Value::String(s) => Sql::Text(s.clone()),
        other => anyhow::bail!("{other} isn't a value SQLite takes"),
    })
}

fn json_of(value: ValueRef) -> Result<Value> {
    Ok(match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(_) => anyhow::bail!("This host's databases hold no blobs."),
    })
}
