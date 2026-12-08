//! Demo mode: this app answers in place of its network, with Home Screen and three example apps it's built with, run on
//! the device as a server runs them (`runtime::demo`), so someone who can't sign in to a network, such as an app store's
//! reviewer, sees the app as a signed-in person does. Nothing leaves the device, and what's added is kept in memory until
//! demo mode is left or the app quits. A link to `/demo` enters it.

use std::sync::Arc;

include!(concat!(env!("OUT_DIR"), "/demo.rs"));

/// The path of the link that enters demo mode.
pub(crate) const PATH: &str = "/demo";

/// Puts the app in demo mode, the client it has open or the one it opens next.
pub(crate) fn enter() {
    let demo = Arc::new(runtime::demo::Demo::new(APPS, crate::hosts::UI, renderer::RUNTIME_VERSION));
    match crate::opened_views() {
        Some(views) => {
            views.client.demonstrate(demo);
            crate::app().shell.reload();
        }
        None => client::demonstrate_from_start(demo),
    }
}
