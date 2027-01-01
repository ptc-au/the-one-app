use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};

use crate::error::{Code, Error, Result};

// Shared by every table and never reused, so a stale or mistyped handle can't reach a live object.
static NEXT_KEY: AtomicU64 = AtomicU64::new(1);

pub struct Table<T> {
    kind: &'static str,
    entries: LazyLock<Mutex<HashMap<u64, Arc<T>>>>,
}

impl<T> Table<T> {
    pub const fn new(kind: &'static str) -> Self {
        Self {
            kind,
            entries: LazyLock::new(Mutex::default),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<u64, Arc<T>>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn insert(&self, value: T) -> u64 {
        let key = NEXT_KEY.fetch_add(1, Ordering::Relaxed);
        self.lock().insert(key, Arc::new(value));
        key
    }

    pub fn get(&self, key: u64) -> Result<Arc<T>> {
        self.lock().get(&key).cloned().ok_or_else(|| {
            Error::new(
                Code::NotFound,
                format!("no {} with handle {key}", self.kind),
            )
        })
    }

    pub fn remove(&self, key: u64) -> Option<Arc<T>> {
        self.lock().remove(&key)
    }

    pub fn remove_where(&self, matches: impl Fn(&T) -> bool) -> Vec<(u64, Arc<T>)> {
        self.lock().extract_if(|_, value| matches(value)).collect()
    }

    pub fn len(&self) -> usize {
        self.lock().len()
    }
}
