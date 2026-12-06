//! An app drawn natively on a computer (`core/ui/src/drawing-primitives/renderer.ts`): its bundle's JS runs in a QuickJS
//! sandbox of its own, on a thread of its own (`js`), the mutations it calls build a tree (`tree`), and the screen (`view`) lays that tree out with
//! Taffy and paints it with the UI library's design tokens (`tokens`) as a scene our renderer draws (`render`, copied
//! from GPUI's), with text laid out by Parley (`text`), sending what the person does back as events.
//! An agent or a test reads and drives it with the inspector (`inspect`).
//! Why one custom GPU renderer across desktop, mobile and WASM on the web: keeps a single rendering target while
//! iterating with no DOM-vs-wgpu drift, and Rune is off the table.

#[cfg(not(target_arch = "wasm32"))]
mod clone;
mod css;
pub mod codes;
pub mod editing;
pub mod geometry;
pub mod inspect;
#[cfg(not(target_arch = "wasm32"))]
mod intl;
pub mod js;
pub mod lifecycle;
pub mod motion;
pub mod mutants;
pub mod platform;
pub mod render;
mod style;
pub mod text;
pub mod tokens;
pub mod tree;
pub mod velocity;
#[cfg(not(target_arch = "wasm32"))]
mod turn;
#[cfg(not(target_arch = "wasm32"))]
mod resize;
pub(crate) mod view;
#[cfg(not(target_arch = "wasm32"))]
mod video;
#[cfg(not(target_arch = "wasm32"))]
pub mod voice;
#[cfg(not(target_arch = "wasm32"))]
pub mod sound;

pub use style::load_styles;
pub use view::inspected::Reply;
pub use view::touch;
#[cfg(feature = "fake")]
pub use view::decoding_takes;
pub use view::{Appearance, Asked, Cursor, FONT, Late, MakeFrame, Notice, Panel, Screen, Title, TitleRow, WindowButton, fonts};

/// This host's runtime version: what it draws, which `clients/web/host.js` says for the web too. An
/// entrypoint that needs a later one isn't drawn: a computer's window says so, and a phone opens it in its page. The
/// UI library's own `RUNTIME_VERSION` (core/ui/src/drawing-primitives/renderer.ts) is the oldest one its tables need, and
/// goes up only when a table changes in a way an older host couldn't read.
pub const RUNTIME_VERSION: u32 = 9;

