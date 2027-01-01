use std::sync::{Arc, Mutex, PoisonError};

use wasmi::errors::{ErrorKind, InstantiationError, MemoryError, TableError};
use wasmi::{
    Config, Engine, Instance, Linker, Memory, Module, Store, StoreLimits, StoreLimitsBuilder,
    TrapCode, TypedFunc,
};

use crate::error::{Code, Error, Result};
use crate::handles::Table;

static ENGINES: Table<EngineEntry> = Table::new("engine");
static INSTANCES: Table<InstanceEntry> = Table::new("instance");

/// The most elements in a guest's tables, which take memory outside its own.
const MAX_TABLE_ELEMENTS: usize = 100_000;
/// wasmi applies the element limit to each table on its own.
const MAX_TABLES: usize = 4;
/// What Blood aligns everything it allocates to.
const BLOOD_ALIGN: u32 = 16;
/// Enough to read why a guest trapped.
const TRAP_REPORT_FUEL: u64 = 10_000;

/// A compiled module. Each has its own wasmi engine, which would otherwise keep the code of every
/// module it ever compiled.
struct EngineEntry(Arc<Module>);

struct InstanceEntry {
    module: Arc<Module>,
    max_memory: usize,
    fuel: u64,
    // `None` before the first call and after a trap, which can leave the guest's memory half
    // changed. The next call starts a new guest.
    guest: Mutex<Option<Guest>>,
}

struct Guest {
    store: Store<StoreLimits>,
    instance: Instance,
    memory: Memory,
    alloc: TypedFunc<(u32, u32), u32>,
    free: TypedFunc<(u32, u32), ()>,
}

pub fn engine_new(wasm: &[u8]) -> Result<u64> {
    let mut config = Config::default();
    config.consume_fuel(true);
    let module = Module::new(&Engine::new(&config), wasm).map_err(Error::invalid)?;
    if let Some(import) = module.imports().next() {
        let (from, name) = (import.module(), import.name());
        return Err(Error::invalid(format!(
            "it imports {from}.{name}, and plugins get no imports"
        )));
    }
    Ok(ENGINES.insert(EngineEntry(Arc::new(module))))
}

pub fn engine_free(engine: u64) {
    ENGINES.remove(engine);
}

/// `fuel` is for each call, and roughly counts instructions.
pub fn instance_new(engine: u64, max_memory: u64, fuel: u64) -> Result<u64> {
    let module = ENGINES.get(engine)?.0.clone();
    let max_memory = usize::try_from(max_memory).map_err(Error::invalid)?;
    Ok(INSTANCES.insert(InstanceEntry {
        module,
        max_memory,
        fuel,
        guest: Mutex::new(None),
    }))
}

pub fn instance_free(instance: u64) {
    INSTANCES.remove(instance);
}

/// Calls `name(input, out) -> length` and returns the length, which can be more than `out` holds.
pub fn instance_call(instance: u64, name: &str, input: &[u8], out: &mut [u8]) -> Result<u64> {
    let entry = INSTANCES.get(instance)?;
    let mut slot = entry.guest.lock().unwrap_or_else(PoisonError::into_inner);
    // Taken, so that the guest is gone if anything below fails.
    let mut guest = match slot.take() {
        Some(guest) => guest,
        None => Guest::start(&entry.module, entry.max_memory, entry.fuel)?,
    };
    match guest.call(name, input, out, entry.fuel) {
        Ok(len) => {
            *slot = Some(guest);
            Ok(len)
        }
        Err(error) => Err(guest.describe(&error)),
    }
}

impl Guest {
    fn start(module: &Module, max_memory: usize, fuel: u64) -> Result<Self> {
        let limits = StoreLimitsBuilder::new()
            .memory_size(max_memory)
            .table_elements(MAX_TABLE_ELEMENTS)
            .instances(1)
            // The size limit is for each memory, so a second one would double what a guest gets.
            .memories(1)
            .tables(MAX_TABLES)
            .trap_on_grow_failure(true)
            .build();
        let mut store = Store::new(module.engine(), limits);
        store.limiter(|limits| limits);
        let started = (|| {
            store.set_fuel(fuel)?;
            let instance =
                Linker::new(module.engine()).instantiate_and_start(&mut store, module)?;
            if let Ok(construct) = instance.get_typed_func::<(), ()>(&store, "__wasm_call_ctors") {
                construct.call(&mut store, ())?;
            }
            let memory = instance
                .get_memory(&store, "memory")
                .ok_or_else(|| wasmi::Error::new("it exports no memory"))?;
            let alloc = instance.get_typed_func(&store, "blood_alloc")?;
            let free = instance.get_typed_func(&store, "blood_free")?;
            Ok((instance, memory, alloc, free))
        })();
        let (instance, memory, alloc, free) = started.map_err(|e| classify(&e, None))?;
        Ok(Self {
            store,
            instance,
            memory,
            alloc,
            free,
        })
    }

    fn call(
        &mut self,
        name: &str,
        input: &[u8],
        out: &mut [u8],
        fuel: u64,
    ) -> std::result::Result<u64, wasmi::Error> {
        self.store.set_fuel(fuel)?;
        let function = self
            .instance
            .get_typed_func::<(u32, u32, u32, u32), u64>(&self.store, name)?;
        let (input_len, out_len) = (guest_len(input.len())?, guest_len(out.len())?);
        let input_at = self.reserve(input_len)?;
        let out_at = self.reserve(out_len)?;
        self.memory
            .write(&mut self.store, input_at as usize, input)?;
        let args = (input_at, input_len, out_at, out_len);
        let len = function.call(&mut self.store, args)?;
        if let Ok(len) = usize::try_from(len)
            && let Some(out) = out.get_mut(..len)
        {
            self.memory.read(&self.store, out_at as usize, out)?;
        }
        self.free.call(&mut self.store, (input_at, input_len))?;
        self.free.call(&mut self.store, (out_at, out_len))?;
        Ok(len)
    }

    fn reserve(&mut self, len: u32) -> std::result::Result<u32, wasmi::Error> {
        match self.alloc.call(&mut self.store, (len, BLOOD_ALIGN))? {
            0 if len > 0 => Err(TrapCode::GrowthOperationLimited.into()),
            at => Ok(at),
        }
    }

    fn describe(&mut self, error: &wasmi::Error) -> Error {
        classify(error, self.blood_trap())
    }

    /// Blood keeps `{ kind, expr, name_ptr, name_len }`, 4 bytes each, about its last trap.
    fn blood_trap(&mut self) -> Option<String> {
        let find = self
            .instance
            .get_typed_func::<(), u32>(&self.store, "__blood_last_trap_ptr")
            .ok()?;
        self.store.set_fuel(TRAP_REPORT_FUEL).ok()?;
        let at = find.call(&mut self.store, ()).ok()? as usize;
        let bytes = self.memory.data(&self.store).get(at..)?.first_chunk()?;
        let name = match u32::from_le_bytes(*bytes) {
            0 => return None,
            1 => "integer_overflow",
            2 => "division_by_zero",
            3 => "shift_out_of_bounds",
            4 => "bounds_check",
            5 => "requires_violation",
            6 => "ensures_violation",
            7 => "arena_out_of_memory",
            9 => "assertion_failed",
            10 => "utf8_boundary",
            other => return Some(format!("blood trap {other}")),
        };
        Some(format!("blood trap: {name}"))
    }
}

fn guest_len(len: usize) -> std::result::Result<u32, wasmi::Error> {
    u32::try_from(len).map_err(|_| wasmi::Error::new("it is too long for WebAssembly"))
}

fn classify(error: &wasmi::Error, blood_trap: Option<String>) -> Error {
    let too_much_memory = || Error::new(Code::OutOfMemory, "it needs too much memory");
    match (error.as_trap_code(), error.kind()) {
        (Some(TrapCode::OutOfFuel), _) => Error::new(Code::OutOfFuel, "it ran for too long"),
        (Some(TrapCode::GrowthOperationLimited), _) => too_much_memory(),
        (Some(_), _) => Error::new(
            Code::Trapped,
            blood_trap.unwrap_or_else(|| error.to_string()),
        ),
        (
            None,
            ErrorKind::Memory(MemoryError::ResourceLimiterDeniedAllocation)
            | ErrorKind::Table(TableError::ResourceLimiterDeniedAllocation)
            | ErrorKind::Instantiation(
                InstantiationError::FailedToInstantiateMemory(
                    MemoryError::ResourceLimiterDeniedAllocation,
                )
                | InstantiationError::FailedToInstantiateTable(
                    TableError::ResourceLimiterDeniedAllocation,
                )
                | InstantiationError::TooManyMemories
                | InstantiationError::TooManyTables,
            ),
        ) => too_much_memory(),
        _ => Error::invalid(error),
    }
}

pub fn live_handles() -> usize {
    ENGINES.len() + INSTANCES.len()
}
