use std::cell::RefCell;

/// Failure codes returned across the C ABI. Blood maps them in `wasm.blood`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum Code {
    Native = -1,
    NotFound = -2,
    Invalid = -3,
    Trapped = -4,
    OutOfFuel = -5,
    OutOfMemory = -6,
}

#[derive(Debug)]
pub struct Error {
    pub code: Code,
    pub message: String,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(code: Code, message: impl ToString) -> Self {
        Self {
            code,
            message: message.to_string(),
        }
    }

    pub fn native(message: impl ToString) -> Self {
        Self::new(Code::Native, message)
    }

    pub fn invalid(message: impl ToString) -> Self {
        Self::new(Code::Invalid, message)
    }
}

thread_local! {
    static LAST: RefCell<Option<Error>> = const { RefCell::new(None) };
}

pub fn set_last(error: Error) {
    LAST.with(|last| *last.borrow_mut() = Some(error));
}

pub fn last_code() -> i32 {
    LAST.with(|last| last.borrow().as_ref().map_or(0, |e| e.code as i32))
}

pub fn last_message() -> String {
    LAST.with(|last| {
        last.borrow()
            .as_ref()
            .map_or_else(String::new, |e| e.message.clone())
    })
}
