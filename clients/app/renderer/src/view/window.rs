//! What the window says of itself over its page: its semantic tree, its notice, its own buttons and title row, whether it's shown, seen or has the keyboard, and a page loaded again in its place.

use super::*;

impl Screen {
    /// The semantic tree, as an agent and a screen reader read it, each frame's page's in its place, after the
    /// window's own: its notice, while it's drawn.
    pub fn semantics(&self) -> Value {
        self.semantics_by(|read| self.grafted(read))
    }

    /// The semantic tree (`semantics`) with each node's `rect` where it's drawn in this window: a frame's page's nodes by
    /// their own page's screen, moved to where the frame is (`grafted_placed`), where each looked up in this one's was another
    /// node's, or none, by which ids the two happened to share.
    pub fn semantics_placed(&self) -> Value {
        self.semantics_by(|read| self.grafted_placed(read, point(0.0, 0.0)))
    }

    fn semantics_by(&self, graft: impl FnOnce(Vec<Value>) -> Vec<Value>) -> Value {
        let mut out = Vec::new();
        if let Some(notice) = &self.notice {
            let action = notice.action.as_ref().filter(|_| self.chrome.action.is_some());
            let children: Vec<Value> = action.map(|(label, _)| json!({"id": NOTICE_ACTION, "role": "button", "name": label, "actions": ["click"]})).into_iter().collect();
            out.push(json!({"id": NOTICE, "role": "status", "live": "polite", "name": notice.text, "children": children}));
        }
        out.extend(graft(self.tree.semantics(0)));
        json!(out)
    }

    /// Presses the window's own node `id` (`NOTICE_ACTION`), as a click on it does. → whether it's one.
    pub(crate) fn press_chrome(&mut self, id: Id) -> bool {
        match id {
            NOTICE_ACTION => match self.notice.as_mut().and_then(|notice| notice.action.as_mut()) {
                Some((_, action)) => action(),
                None => return false,
            },
            _ => return false,
        }
        true
    }

    /// Its window came on screen, or went, as a panel does as it's summoned and put away: its page is told, as a
    /// browser's page is by `visibilitychange`.
    pub fn shown(&mut self, visible: bool) {
        if self.visible == visible {
            return;
        }
        self.visible = visible;
        // Resumed before it's told, so it hears it; frozen only after, as it's told first (`lifecycle`).
        self.lifecycle();
        for child in self.frames.values_mut() {
            child.screen.shown(visible);
        }
        // Shown again, it has the keyboard where it says `autofocus`, as a page opened does, from its first key on;
        // put away, nothing keeps it, so nothing left with it is pressed as it comes back.
        self.focus.autofocused.clear();
        self.focus(if visible { self.tree.autofocused().max() } else { None });
        if visible {
            self.focus.autofocused.extend(self.tree.autofocused());
        }
        // Its frames' pages are told by their own `shown`, above.
        self.message(&json!({"jsonrpc": "2.0", "method": "ui/notifications/host-context-changed", "params": {"visible": visible}}));
    }

    /// Its page, and each frame's, is told whether it's seen (`hostContext.visible`, as the DOM's `visibilityState`
    /// says it): not while it's put away, or its app is in the background, where it keeps what it shows and the keyboard.
    pub fn seen(&mut self, seen: bool) {
        if self.backgrounded == !seen {
            return;
        }
        self.backgrounded = !seen;
        self.lifecycle();
        for child in self.frames.values_mut() {
            child.screen.seen(seen);
        }
        self.message(&json!({"jsonrpc": "2.0", "method": "ui/notifications/host-context-changed", "params": {"visible": seen}}));
    }

    /// Its page's lifecycle (`crate::lifecycle`) as what it depends on is now: frozen, with its frames' pages, once it's
    /// been hidden long enough or its person is away, unless something keeps it awake, and resumed as that changes. A
    /// frame's page is its window's: frozen and resumed with it.
    pub(crate) fn lifecycle(&mut self) {
        if self.nested {
            return;
        }
        let now = crate::lifecycle::Now {
            at: self.js.clock().now().max(0.0) as u64,
            seen: self.menu_bar || (self.visible && !self.backgrounded),
            focused: self.active,
            idle: self.idle,
            touched: self.touched,
            awake: self.awake(),
        };
        match self.lifecycle.step(now) {
            Some(crate::lifecycle::Do::Freeze) => self.freeze(true),
            Some(crate::lifecycle::Do::Resume) => self.freeze(false),
            None => {}
        }
    }

    /// Where its page is in its lifecycle, and when, on its clock, it's next frozen if nothing changes first.
    pub fn lifecycle_state(&self) -> (crate::lifecycle::State, Option<u64>) {
        (self.lifecycle.state, self.lifecycle.due())
    }

    /// Freezes its page and its frames' pages, or resumes them.
    fn freeze(&mut self, freeze: bool) {
        eprintln!("{} its page", if freeze { "froze" } else { "resumed" });
        if freeze {
            self.js.freeze();
        } else {
            self.js.resume();
        }
        for child in self.frames.values_mut() {
            child.screen.freeze(freeze);
        }
    }

    /// Whether something keeps its page awake, as Chrome keeps a tab with a live WebRTC connection: a call (a voice
    /// given `ice`, not one that only lists the devices), or a live video, its own or a frame's page's.
    pub fn awake(&self) -> bool {
        #[cfg(not(target_arch = "wasm32"))]
        let own = self.voices.values().any(|voice| voice.call) || self.videos.values().any(crate::video::Video::live);
        #[cfg(target_arch = "wasm32")]
        let own = false;
        own || self.frames.values().any(|child| child.screen.awake())
    }

    /// It was touched, by its person or an agent's inspector: it isn't away for `AWAY` from now, whatever the device's
    /// idle time says.
    pub(crate) fn here(&mut self) {
        if self.nested {
            return;
        }
        self.touched = Some(self.js.clock().now().max(0.0) as u64);
        self.lifecycle();
    }

    /// The window button last pressed, once, for its window to do.
    pub fn take_window_button(&mut self) -> Option<WindowButton> {
        self.window_button.take()
    }

    /// The system's menu for text a secondary click asked for, once.
    pub fn take_text_menu(&mut self) -> Option<TextMenu> {
        self.text_menu.take()
    }

    /// Its window got or lost the keyboard: the caret shows only while it has it, and an input losing it keeps what
    /// was being composed in it.
    pub fn activate(&mut self, active: bool) {
        self.active = active;
        if active {
            self.here();
        }
        self.lifecycle();
        self.editing.blink = self.js.clock().now();
        if let Some(id) = self.focus.focused.filter(|id| !active && self.editing.fields.contains_key(id)) {
            self.edit(id, Field::finish_composition);
        }
        self.unused();
    }

    /// Whether something is under way on its page that a new version of it would lose: a press held or dragged, text
    /// being selected or composed, or what its person typed that its app hasn't taken (`typed`).
    pub fn in_use(&self) -> bool {
        self.captured.is_some()
            || self.drag.is_some()
            || self.editing.selecting.is_some()
            || self.editing.fields.values().any(Field::composing)
            || self.typed()
    }

    /// Does what waits for its page not to be in use (`when_unused`), if it isn't: as input ends, and as its app takes
    /// what was typed.
    pub fn unused(&mut self) {
        if !self.when_unused.is_empty() && !self.in_use() {
            for unused in std::mem::take(&mut self.when_unused) {
                unused();
            }
        }
    }

    /// Readies `page`, a new version of its app's page made for the same window, to start beside it until it takes its
    /// place (`reload`): laid out in its room and drawn as its window is, and woken as it is, so it runs and answers
    /// while this one still shows.
    pub fn beside(&self, page: &mut Screen) {
        page.room = self.room;
        page.insets = self.insets;
        page.theme = self.theme;
        page.appearance = self.appearance;
        page.reduced_motion = self.reduced_motion;
        page.reduced_transparency = self.reduced_transparency;
        page.pressure = self.pressure;
        page.text_size = self.text_size;
        page.full_screen = self.full_screen;
        page.visible = self.visible;
        page.backgrounded = self.backgrounded;
        page.idle = self.idle;
        page.touched = self.touched;
        page.menu_bar = self.menu_bar;
        page.active = self.active;
        page.touch = self.touch;
        page.see_through = self.see_through;
        page.rail = self.rail;
        page.hz = self.hz;
        if let Some(wake) = &self.wake {
            page.on_post(wake.clone());
        }
    }

    /// Shows `page`, a new version of its app's page made for the same window, in its page's place, as a browser's tab
    /// loads again: what's the window's stays (its room and insets, its title, theme and buttons, what it says over its
    /// page, the device and its clipboard, and what wakes it), and what was the page's goes with it.
    pub fn reload(&mut self, mut page: Screen) {
        self.beside(&mut page);
        page.title = self.title.take();
        page.window_buttons = std::mem::take(&mut self.window_buttons);
        page.panel = self.panel.take();
        page.notice = self.notice.take();
        page.shortcut = self.shortcut.take();
        page.make_frame = page.make_frame.or_else(|| self.make_frame.take());
        page.clipboard = std::mem::replace(&mut self.clipboard, Box::new(editing::Memory::default()));
        page.device = std::mem::replace(&mut self.device, Box::new(()));
        *self = page;
    }

    /// Its title row, where its window has one over its page (a unified toolbar): how tall it is, and where in it
    /// something takes a press (a button, a field, words that select), which the rest of it doesn't, so the window
    /// moves held there, as a title bar does.
    /// What its page says moves the window (`appRegion`) is part of it too, with or without a title row.
    pub fn title_row(&self) -> Option<TitleRow> {
        let height = if self.title.is_some() { self.insets.top } else { 0.0 };
        if height == 0.0 && self.chrome.drag_regions.is_empty() {
            return None;
        }
        // What takes a press, or a hold, in the row or drawn over what moves the window, keeps it: a button, an input,
        // what's held to edit it, whether it's in what moves the window or drawn over it from outside it, as the
        // launcher's + and Done are over its card. Placing is in paint order, so what's over a region is placed after
        // it; what's drawn under one isn't over it.
        let regions: Vec<(usize, Bounds<f32>)> = self.chrome.drag_regions.iter().filter_map(|(region, bounds)| self.placed.iter().position(|(id, _)| id == region).map(|at| (at, *bounds))).collect();
        let over = |at: usize, placed: &Placed| placed.shown.origin.y < height || regions.iter().any(|(region, bounds)| *region < at && bounds.intersects(&placed.shown));
        let takes = |id: &Id, placed: &Placed| placed.pointer && (placed.pressable || placed.input || self.tree.nodes.get(id).is_some_and(|node| node.listens("pointerdown")));
        let mut taken: Vec<Bounds<f32>> = self.placed.iter().enumerate().filter(|(at, (id, placed))| takes(id, placed) && over(*at, placed)).map(|(_, (_, placed))| placed.shown).collect();
        // Words in the row are selected where they're pressed, as a page's are, so its title can be copied; the rest
        // of the row moves the window.
        if !crate::mutants::mutant("title-words-move") {
            taken.extend(self.editing.texts.values().flat_map(super::selection::Shown::lines).filter(|line| line.origin.y < height));
        }
        taken.extend(self.chrome.kept_regions.iter().copied());
        taken.extend(self.chrome.buttons.iter().map(|(_, bounds)| *bounds));
        taken.extend(self.chrome.action);
        Some(TitleRow { height, taken, regions: self.chrome.drag_regions.iter().map(|(_, bounds)| *bounds).collect() })
    }
}
