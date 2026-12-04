//! Which posts have every word of a query, ignoring ASCII case: posts' bodies are written to memory one after another,
//! each ended by a 0 byte, and the query after them; the indexes of the posts found are written as u32s after that.
#![no_std]

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Where the caller may write: the start of free memory, past this module's own data.
#[unsafe(no_mangle)]
pub extern "C" fn base() -> usize {
    unsafe extern "C" {
        static __heap_base: u8;
    }
    unsafe { &__heap_base as *const u8 as usize }
}

fn lower(b: u8) -> u8 {
    b.to_ascii_lowercase()
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    let first = lower(needle[0]);
    let mut i = 0;
    while i + needle.len() <= hay.len() {
        if lower(hay[i]) == first && hay[i..i + needle.len()].iter().zip(needle).all(|(a, b)| lower(*a) == lower(*b)) {
            return true;
        }
        i += 1;
    }
    false
}

/// Searches `posts` (`posts_len` bytes) for `query` (`query_len` bytes), writing each found post's index at `out`; how
/// many were found.
#[unsafe(no_mangle)]
pub extern "C" fn search(posts: *const u8, posts_len: usize, query: *const u8, query_len: usize, out: *mut u32) -> u32 {
    let posts = unsafe { core::slice::from_raw_parts(posts, posts_len) };
    let query = unsafe { core::slice::from_raw_parts(query, query_len) };
    let mut found = 0u32;
    for (index, body) in posts.split(|&b| b == 0).enumerate() {
        if query.split(|&b| b == b' ').filter(|w| !w.is_empty()).all(|w| contains(body, w)) {
            unsafe { *out.add(found as usize) = index as u32 };
            found += 1;
        }
    }
    found
}
