//! A frame, in its passes (`paint`): what's styled again (`plan`), the tree styled, laid out and painted with the window's own title and notice over it (`draw`), what's kept of it (`keep`), and what's told of where things landed.

use super::*;

/// The painter of a frame of `$screen`'s, as `$plan` says, painting into `$scene`.
macro_rules! painter {
    ($screen:ident, $plan:expr, $text:expr, $atlas:expr, $scene:expr, $stretched:expr, $handles:expr) => {
        Painter {
                tree: &$screen.tree,
                layout: &mut $screen.layout,
                changed: &$plan.changed,
                moving: &$plan.moving,
                below: &$plan.below,
                everything: $plan.everything,
                frame: $screen.frame,
                gone: Vec::new(),
                text: $text,
                atlas: $atlas,
                scene: $scene,
                scale: $plan.scale,
                conditions: $plan.conditions,
                states: &$screen.states,
                scrolled: &mut $screen.scrolled,
                stretched: $stretched,
                fields: &$screen.editing.fields,
                drawn: &mut $screen.editing.drawn,
                texts: &mut $screen.editing.texts,
                selected: $screen.editing.selected.map(|selected| (selected.id, selected.range())),
                caret: $plan.caret,
                handles: $handles,
                pictures: &mut $screen.pictures,
                fetched: &$screen.fetched,
                wanted: Vec::new(),
                time: $plan.now,
                since: $screen.changed.take().unwrap_or($plan.now).min($plan.now),
                transitions: &mut $screen.transitions,
                animating: false,
                softened: false,
                window: $plan.window,
                shows: $plan.window,
                turn: TransformationMatrix::unit(),
                stacked: Default::default(),
                path: Vec::new(),
                glass: $screen.panel.is_some(),
                fill: $screen.panel.filter(|panel| panel.fill).map(|_| colour_token("card", $plan.conditions)),
                frames: &$screen.frames,
                #[cfg(not(target_arch = "wasm32"))]
                videos: &mut $screen.videos,
                layers: &mut $screen.layers,
                layered: &$plan.layered,
                surfaces: Surfaces::default(),
                unseen: !$screen.visible,
                afresh: $screen.afresh,
                recording: None,
                filtering: None,
                grouping: false,
                parts: Vec::new(),
                livable: &$plan.livable,
                live: None,
                segments: Vec::new(),
                held: false,
            }
    };
}

impl Screen {
    /// The conditions its tokens' values vary by, as its window is now.
    pub(super) fn conditions(&self) -> Conditions {
        let insets = self.page_insets();
        let insets = [insets.top, insets.right, insets.bottom, insets.left].map(|inset| inset.round().max(0.0) as u16);
        let title_bar = if self.chrome.title_start > 0 { [self.chrome.title_start, if self.chrome.title_end > 0 { self.chrome.title_end } else { 16 }] } else { self.title_bar };
        let (phone, rem) = match self.text_size {
            Some(size) => (true, (size * 100.0).round() as u16),
            None => (false, Conditions::default().rem),
        };
        Conditions { dark: self.dark(), touch: self.touch, phone, reduced_motion: self.reduced_motion, reduced_transparency: self.reduced_transparency, insets, title_bar, page: self.page, rem, inline: self.inline }
    }

    /// How tall its content is where it's shown inline, in whole CSS pixels, when that changed since it was last asked:
    /// what its host is told (`ui/notifications/size-changed`).
    pub fn take_content_height(&mut self) -> Option<f32> {
        let height = self.measured_height.filter(|_| self.inline)?.ceil();
        (self.told_height.replace(height) != Some(height)).then_some(height)
    }

    /// Whether the frame it last painted showed its app's icon (`splashing`), which what it paints next fades from.
    pub fn showed_splash(&self) -> bool {
        self.seen.as_ref().is_some_and(|seen| seen.splash)
    }

    /// Draws its canvas over what it painted, `opacity` as opaque: its page's background with nothing on it, under its
    /// title row where its window has one (`title_row`), as its window shows while its page starts (`platform`'s
    /// `Cover`).
    pub(crate) fn paint_canvas(&self, room: Size<Pixels>, scale: f32, opacity: f32, scene: &mut Scene) {
        let (_, background) = Text::root(self.conditions());
        let Some(background) = background.filter(|_| !self.see_through) else { return };
        let top = if self.title.is_some() { self.insets.top } else { 0.0 };
        let canvas = Bounds { origin: point(0.0, top), size: Size { width: room.width.0, height: (room.height.0 - top).max(0.0) } };
        scene.insert_primitive(Quad {
            order: 0,
            border_style: Default::default(),
            bounds: canvas.scale_to(scale),
            content_mask: ContentMask::from(canvas.scale_to(scale)),
            background: Hsla { a: background.a * opacity, ..background },
            border_color: Hsla::default(),
            corner_radii: Corners::default(),
            border_widths: Edges::default(),
            transformation: TransformationMatrix::unit(),
        });
    }

    /// What its atlas keeps for it (`Atlas::trim`): what it keeps that a frame may draw again without painting it (its
    /// layers' scenes, and each frame's page's scene as it last drew itself), and the pictures it last painted, shown
    /// or not, which a frame that shows them (a page swiped in after the window's been still a while) has at once,
    /// with what each frame's page keeps.
    pub fn kept<'a>(&'a self, scenes: &mut Vec<&'a Scene>, pictures: &mut Vec<u64>) {
        for part in self.layers.values().flat_map(|layer| &layer.parts) {
            if let Part::Scene(scene, _) = part {
                scenes.push(scene);
            }
        }
        for segment in &self.segments {
            scenes.push(match segment {
                Segment::Still(scene) => scene,
                Segment::Live(live) => &live.scene,
            });
        }
        pictures.extend(&self.pictures.looked_up);
        for child in self.frames.values() {
            scenes.push(&child.scene);
            child.screen.kept(scenes, pictures);
        }
    }

    /// Its GPU was lost, and what it drew with is made again: what it kept in the old atlas (its pictures, and the
    /// layers drawn from them) goes, and it's all drawn afresh, its frames' pages too.
    pub fn gpu_lost(&mut self) {
        self.pictures.forget();
        self.layers.clear();
        self.segments.clear();
        self.seen = None;
        for child in self.frames.values_mut() {
            child.screen.gpu_lost();
        }
    }

    /// Where its page asked for the system's own material, as it was last drawn, which a panel's host puts under it.
    pub fn glass(&self) -> &[crate::platform::Glass] {
        &self.chrome.glass
    }

    /// Paints the screen into `scene`, a scene of its own, all of it, as an offscreen picture of it is: `paint` keeps the
    /// scene a frame that changes nothing drew, which a new scene doesn't have. What moves by itself is where it was in
    /// the frame it last painted: painted at the clock's time, a spinner a late refresh left undrawn was a step on from
    /// the one on the screen.
    pub fn paint_afresh(&mut self, size: Size<Pixels>, scale: f32, text: &mut TextSystem, atlas: &Atlas, scene: &mut Scene) {
        self.seen = None;
        self.afresh = true;
        self.paint(self.painted_at, size, scale, text, atlas, scene);
        self.afresh = false;
    }

    /// Paints the screen into `scene`, `size` logical pixels at `scale` device pixels each, as a frame's passes, in
    /// order, as GPUI's and Flutter's frames run theirs: the page told its room; each frame's page painted; whether
    /// anything it shows changed, and what's styled again and what's drawn from a layer (`plan`); the tree styled, laid
    /// out and painted (`draw`); what that drew kept, for the pointer, the keyboard and the window (`keep`); and then the
    /// keyboard where a dialog came or went (`settle_focus`), and what's told of where things landed (`tell_placed`).
    /// What moves by itself (a scroll's coast, a spring, a transition) is drawn where it is at the time of the frame
    /// it's for, `at`, the display's (as `requestAnimationFrame` is told it, Core Animation's link and Flutter's frames
    /// have it), or with none (drawn as input came), now: drawn at the time it was painted, a frame the loop's own clock
    /// drew a quarter refresh late for a link that stopped moved a step and a quarter, and the next three quarters.
    /// → whether it painted anything, which a frame that changed nothing doesn't: the scene drawn last is it.
    pub fn paint(&mut self, at: Option<Instant>, size: Size<Pixels>, scale: f32, text: &mut TextSystem, atlas: &Atlas, scene: &mut Scene) -> bool {
        // Its atlas let tiles go since it last painted, none it keeps (`kept`): each picture it no longer has is decoded
        // again as it's next drawn.
        if std::mem::replace(&mut self.evictions, atlas.evictions()) != self.evictions {
            self.pictures.evicted(atlas);
            self.segments.clear();
        }
        self.tell_room(size);
        self.paint_frames(at, scale, text, atlas);
        #[cfg(not(target_arch = "wasm32"))]
        if self.video_frames(atlas) {
            self.pictures.decoded += 1;
        }
        crate::render::watchdog::doing("laying out and painting");
        let started = crate::platform::on_cpu();
        self.cost.script += self.js.script();
        // A frame that changes nothing paints nothing: the scene drawn last is kept.
        let now = at.map_or_else(|| self.js.clock().now(), |at| crate::platform::time_at(self.js.clock(), at));
        let Some(plan) = self.plan(now, size, scale) else { return false };
        // Where only what its keyframes move moves, only it is painted again (`repaint`).
        let placed = crate::render::scene::placed();
        let drawn = if plan.partial { self.repaint(&plan, text, atlas, scene) } else { self.draw(&plan, text, atlas, scene) };
        self.cost.recorded += (crate::render::scene::placed() - placed) as u32;
        let modal = drawn.modal;
        let intersections = self.keep(drawn, &plan);
        self.painted = (plan.window.size, scale);
        self.painted_at = Some(at.unwrap_or_else(crate::platform::now));
        if plan.partial {
            self.pictures.drawn_in_part();
        } else {
            self.pictures.drawn();
        }
        self.tell_settled();
        scene.finish();
        self.settle_focus(modal);
        self.tell_placed(intersections, plan.scrolled.then_some(plan.now));
        self.cost.paint += crate::platform::on_cpu().saturating_sub(started);
        self.cost.painted += 1;
        true
    }

    /// The page is told when its room, its motion, its insets or the device's pressure change, as a frame's host tells
    /// an MCP App.
    fn tell_room(&mut self, size: Size<Pixels>) {
        self.room = Size { width: size.width.0, height: size.height.0 };
        let now = (self.room, self.reduced_motion, self.page_insets(), self.pressure);
        if self.told.is_some_and(|told| told != now) {
            self.told = Some(now);
            let context = json!({
                "containerDimensions": {"width": self.room.width, "height": self.room.height},
                "reducedMotion": self.reduced_motion,
                "pressure": self.pressure.name(),
                "safeAreaInsets": self.safe_area(),
            });
            self.message(&json!({"jsonrpc": "2.0", "method": "ui/notifications/host-context-changed", "params": context}));
        }
    }

    /// Each frame's page first, in the room its frame had, as this one looks, which this frame splices in.
    fn paint_frames(&mut self, at: Option<Instant>, scale: f32, text: &mut TextSystem, atlas: &Atlas) {
        let page_insets = self.page_insets();
        for (id, child) in &mut self.frames {
            let screen = &mut child.screen;
            (screen.theme, screen.appearance, screen.reduced_motion, screen.reduced_transparency, screen.touch) = (self.theme, self.appearance, self.reduced_motion, self.reduced_transparency, self.touch);
            screen.active = self.active && self.focus.focused == Some(*id);
            // What of the window's own safe area its frame reaches, as an iframe's `env(safe-area-inset-*)` is: its page keeps clear of the part under it.
            let (rect, insets) = (child.rect, page_insets);
            screen.insets = Edges {
                top: (insets.top - rect.origin.y).max(0.0),
                left: (insets.left - rect.origin.x).max(0.0),
                bottom: (insets.bottom - (self.room.height - rect.origin.y - rect.size.height)).max(0.0),
                right: (insets.right - (self.room.width - rect.origin.x - rect.size.width)).max(0.0),
            };
            // Mutant: a frame's page told of no safe area, as before 132237a0e (L66).
            if crate::mutants::mutant("safe-area") {
                screen.insets = Default::default();
            }
            // A page that says it's another height has its frame laid out again.
            if child.height != screen.content_height {
                child.height = screen.content_height;
                self.layout.conditions = None;
            }
            if child.rect.size.width > 0.0 && child.rect.size.height > 0.0 {
                screen.paint(at, Size { width: Pixels(child.rect.size.width), height: Pixels(child.rect.size.height) }, scale, text, atlas, &mut child.scene);
                self.again |= screen.take_again();
            }
        }
    }

    /// What this frame draws: nothing, where nothing it shows has changed, which keeps the scene drawn last and costs
    /// nothing; or what's styled again (what changed, what's moving, each input, as its words are its field's, and
    /// what's changed state, with what's around it, so the rest is kept as it was laid out), and what's drawn from a
    /// layer, moved, rather than painted again.
    fn plan(&mut self, now: f64, size: Size<Pixels>, scale: f32) -> Option<Plan> {
        let conditions = self.conditions();
        let window = Bounds { origin: point(0.0, 0.0), size: Size { width: size.width.0, height: size.height.0 } };
        self.pictures.take();
        self.coast(now);
        self.states.focused = self.focus.focused;
        self.states.touch = self.touch;
        let caret = self.caret_shows();
        let hovering = |bounds: &Bounds<f32>| self.pointer.is_some_and(|at| bounds.contains(&at));
        let mut fields: Vec<_> = self.editing.fields.iter().map(|(id, field)| (*id, field.display(), field.value(), field.placed(), field.upstream())).collect();
        fields.sort_by_key(|(id, ..)| *id);
        let seen = Seen {
            size: (window.size, scale),
            conditions,
            states: self.states.clone(),
            scrolled: self.scrolled.clone(),
            stretched: self.stretched().into_iter().collect(),
            fields,
            caret,
            handles: self.handles_on(),
            hovering: self.chrome.action.as_ref().is_some_and(hovering),
            notice: self.notice.as_ref().map(|notice| (notice.text.clone(), notice.action.as_ref().map(|(label, _)| label.clone()))),
            title: self.title.as_ref().map(|title| (title.name.clone(), title.start)),
            splash: self.splashing(),
            panel: self.panel.map(|panel| (panel.corner, panel.fill)),
            line: self.line(),
            tip: self.tip,
            fetched: self.fetched.len(),
            decoded: self.pictures.decoded,
            #[cfg(not(target_arch = "wasm32"))]
            videos: self.videos.values().map(crate::video::Video::copied).sum(),
            frames: self.frames.iter().map(|(id, child)| (*id, child.screen.frame)).collect(),
        };
        // What changed since (`changed`), as a node held by a finger that's moved, is drawn, though nothing else did.
        let unchanged = self.changed.is_none() && self.tree.unchanged() && self.seen.as_ref() == Some(&seen) && self.stale_lists().is_empty();
        if unchanged && !self.animating {
            return None;
        }
        // What's kept of what only moves, grows or fades is drawn again where what it draws from changed: anything
        // fetched, decoded or in another frame's page, or the window's conditions; and what a box in it scrolled.
        let scrolled = self.seen.as_ref().is_some_and(|was| (&was.scrolled, &was.stretched) != (&seen.scrolled, &seen.stretched));
        if self.seen.as_ref().is_none_or(|was| (was.size, was.conditions, was.fetched, was.decoded, &was.frames) != (seen.size, seen.conditions, seen.fetched, seen.decoded, &seen.frames)) {
            self.layers.clear();
        } else if let Some(was) = self.seen.as_ref().filter(|_| scrolled) {
            let all = was.scrolled.keys().chain(seen.scrolled.keys()).chain(was.stretched.keys()).chain(seen.stretched.keys());
            let boxes: HashSet<Id> = all.filter(|id| (was.scrolled.get(id), was.stretched.get(id)) != (seen.scrolled.get(id), seen.stretched.get(id))).copied().collect();
            let layers = std::mem::take(&mut self.layers);
            self.layers = layers.into_iter().filter(|(id, _)| !boxes.iter().any(|scrolled| self.within(*scrolled, *id))).collect();
        }
        self.seen = Some(seen);
        // What's styled again: what changed, what's moving, each input (its words are its field's), and what's
        // changed state, with what's around it, so the rest is kept as it was laid out.
        let everything = self.layout.conditions != Some(conditions);
        self.layout.conditions = Some(conditions);
        let mut changed = self.tree.take_changed();
        let moving = self.transitions.moving();
        let mut below = HashSet::new();
        let states = self.states.changed(&self.styled);
        self.styled = self.states.clone();
        // A text inside a text is drawn as a run of the one it's in, which is styled again as its state changes.
        changed.extend(states.iter().filter_map(|id| self.tree.outer_text(*id)));
        // A list whose rows' heights changed holds their room again (`list`).
        let stale = self.stale_lists();
        for id in changed.iter().chain(&moving).chain(&states).copied().chain(self.tree.inputs()).chain(stale) {
            let mut at = Some(id);
            while let Some(id) = at.filter(|id| below.insert(*id)) {
                at = self.tree.parent(id);
            }
        }
        // What's moving, growing or fading and nothing else, with nothing in it changing, moving otherwise or holding
        // the keyboard, is drawn from its layer, moved; anything else in it that changes draws it all again.
        let whole = self.transitions.moving_whole(now);
        let mut touched = HashSet::new();
        let focused = self.states.focused.filter(|id| self.editing.fields.contains_key(id));
        for id in changed.iter().chain(&states).chain(moving.iter().filter(|id| !whole.contains(id))).chain(&focused).copied() {
            let mut at = Some(id);
            while let Some(id) = at.filter(|id| touched.insert(*id)) {
                at = self.tree.parent(id);
            }
        }
        // What's in a layer and moving as a layer of its own is drawn into it each frame, where it's moved to, as a
        // compositor draws a sublayer; anything else moving in it draws it again.
        let drawing: Vec<Id> = moving.iter().filter(|id| !whole.contains(id) || touched.contains(id)).copied().collect();
        for id in &drawing {
            let mut at = self.tree.parent(*id);
            while let Some(id) = at.filter(|id| touched.insert(*id)) {
                at = self.tree.parent(id);
            }
        }
        // What says it's about to move (`will-change`) is one as it holds still too: drawn ahead, it only moves then.
        // A text is none: it's drawn where it is each frame, as one in a layer is (`Painter::paint_node`).
        let text = |id: &Id| !crate::mutants::mutant("text-stretched") && self.tree.nodes.get(id).is_some_and(|node| matches!(node.kind, Kind::Text | Kind::RawText));
        // What cross-dissolves with less motion is drawn from its layer, where it was and where it rests, even as
        // what's in it changes, which draws its layer again, as a snapshot is taken then (`Transitions::dissolving`).
        let dissolving: HashSet<Id> = whole.iter().filter(|id| self.transitions.dissolving(**id, now).is_some()).copied().collect();
        let layered: HashSet<Id> = whole.iter().chain(&self.layout.will_change).filter(|id| (!touched.contains(id) || dissolving.contains(id)) && !text(id)).copied().collect();
        self.layers.retain(|id, layer| (layered.contains(id) || (layer.grouped && !touched.contains(id))) && !(dissolving.contains(id) && touched.contains(id)));
        // Mutant: each third frame every surface dropped and what's in it painted again, as when promotion was guessed
        // from what moved the frame before and flipped.
        if crate::mutants::mutant("surface-dropped") && self.frame % 3 == 2 {
            self.layers.clear();
        }
        self.frame += 1;
        // What goes through keyframes that only turn, move, grow or fade it (a spinner) is painted as a part of its own
        // (`Live`). Where nothing else changed and everything moving is in one of them, as the frame before painted them,
        // only they're painted again, and the rest of the frame is drawn from the parts it kept (`repaint`).
        let livable = self.transitions.paint_only();
        let lives: Vec<Id> = self.segments.iter().filter_map(|segment| if let Segment::Live(live) = segment { Some(live.id) } else { None }).collect();
        let partial = unchanged && !lives.is_empty() && !self.held && moving.is_subset(&self.moved) && dissolving.is_empty() && self.transitions.behind().is_empty();
        Some(Plan { conditions, window, scale, now, caret, everything, changed, moving, below, layered, livable, scrolled, partial })
    }

    /// Styles, lays out and paints the tree into `scene`, as `plan` says, and the window's own title and notice
    /// over it. → what the painter found as it drew.
    fn draw(&mut self, plan: &Plan, text: &mut TextSystem, atlas: &Atlas, scene: &mut Scene) -> Drawing {
        let Plan { conditions, window, scale, .. } = *plan;
        scene.clear();
        let splashing = self.splashing();
        let line = self.line();
        let stretched = self.stretched();
        let handles = self.handles_on();
        let notice_at = self.notice_at();
        let mut painter = painter!(self, plan, text, atlas, scene, stretched, handles);
        // The window, as a page's body: its root's background and text, scrolling what's taller than it.
        let (body, background) = Text::root(conditions);
        // A panel has no background of its own: what its page draws is over the system's glass, or the host's fill.
        match self.panel {
            None if self.see_through => {}
            None => painter.quad(window, ContentMask::from(window), background.unwrap_or_default(), Edges::default(), Hsla::default(), Corners::default(), false, 1.0),
            Some(panel) if panel.whole => {
                if let Some(fill) = painter.fill {
                    painter.quad(window, ContentMask::from(window), fill, Edges::default(), Hsla::default(), Corners::all(panel.corner), false, 1.0);
                }
            }
            Some(_) => {}
        }
        let root = painter.build(0, body, true);
        // What goes through its keyframes by a timeline is styled again after what names it, as it's now, wherever each
        // is in the tree, so both are drawn as they are in the same frame.
        for id in painter.transitions.behind() {
            if let Some(kept) = painter.layout.kept.get(&id) {
                let (inherited, state) = (kept.inherited, kept.state);
                painter.restyle(id, inherited, state, false);
            }
        }
        // What's no longer in the tree goes, unless it moved elsewhere in it.
        for id in std::mem::take(&mut painter.gone) {
            painter.layout.forget(id, painter.frame, painter.transitions);
        }
        painter.layout.place_fixed(painter.tree);
        let available = taffy::geometry::Size { width: AvailableSpace::Definite(window.size.width), height: AvailableSpace::Definite(window.size.height) };
        let laying_out = crate::platform::on_cpu();
        // Inline, its root is as tall as its content first, which is how tall its host is told it is.
        if conditions.inline {
            painter.layout.root_height(root, taffy::style::Dimension::auto());
        }
        let mut measured = lay_out(painter.layout, painter.text, root, available);
        // A list's rows laid out as other than it placed them for (a row grown, or one it hadn't drawn) are placed again
        // as they are, and laid out again, in this frame, as rows in a column would be.
        if measured.is_ok() && painter.layout.measure_lists(painter.tree) {
            for id in painter.layout.lists.iter().filter(|(_, listed)| listed.stale).map(|(id, _)| *id).collect::<Vec<_>>() {
                if let Some(node) = painter.tree.nodes.get(&id) {
                    painter.layout.hold(id, node, painter.tree);
                }
            }
            measured = lay_out(painter.layout, painter.text, root, available);
            self.again |= painter.layout.measure_lists(painter.tree);
        }
        self.cost.layout += crate::platform::on_cpu().saturating_sub(laying_out);
        // Inline, its host sizes its frame to how tall its content is, which its root laid out. Where that's more than its
        // window, its root is its window's, with what's in it scrolled, as it is anywhere; and a page that's all placed
        // over its window (a split's screens pushed over each other) has no height of its own, so it keeps its window's.
        if measured.is_ok() && conditions.inline {
            let content = painter.layout.taffy.layout(root).map_or(0.0, |laid| laid.size.height);
            let sized = content >= 1.0;
            if content > window.size.height || !sized {
                painter.layout.root_height(root, taffy::style::Dimension::percent(1.0));
                measured = lay_out(painter.layout, painter.text, root, available);
            }
            self.measured_height = sized.then_some(content);
        }
        // Painted, then placed for the pointer, Tab and the window from the layout as painted (`Placer`).
        let placing = match measured {
            Err(error) => {
                log::error!("its layout failed: {error}");
                Placing::default()
            }
            Ok(()) => {
                painter.laid_out();
                painter.paint(root, point(0.0, 0.0), Transform::NONE, ContentMask::from(window), 1.0);
                // A surface not drawn from goes: what it was of no longer is one, or is drawn in what it's in.
                painter.layers.retain(|id, _| painter.surfaces.drawn.contains_key(id));
                self.surfaces = std::mem::take(&mut painter.surfaces);
                self.cost.surfaces_painted += self.surfaces.drawn.values().filter(|surfaced| **surfaced != Surfaced::Kept).count() as u32;
                let (placed, marks) = place(&mut painter, root, plan, self.panel);
                self.marks = marks;
                placed
            }
        };
        // The window's title, over its page.
        let hovering = |bounds: &Bounds<f32>| self.pointer.is_some_and(|at| bounds.contains(&at));
        let edge = self.full_screen.then_some(EDGE);
        // What's under the pointer, or has the keyboard by Tab, is lit.
        let keyed = |id: Id| self.states.focus_visible && self.focus.focused == Some(id);
        // Its own window buttons, as a header bar's: at the title row's start, before the title, and at its end,
        // which the page's top bar stops short of.
        const BUTTON: f32 = 24.0;
        const EDGE_GAP: f32 = 12.0;
        let (starts, ends) = &self.window_buttons;
        let mut buttons = Vec::new();
        for (at, kind) in starts.iter().enumerate() {
            buttons.push((*kind, Bounds { origin: point(EDGE_GAP + at as f32 * (BUTTON + 8.0), (self.insets.top - BUTTON) / 2.0), size: Size { width: BUTTON, height: BUTTON } }));
        }
        for (at, kind) in ends.iter().rev().enumerate() {
            // Windows' are Windows' own shape: flush with the window's edge and as tall as the row, in a row.
            buttons.push((
                *kind,
                if cfg!(windows) {
                    Bounds { origin: point(window.size.width - (at + 1) as f32 * CAPTION_BUTTON, 0.0), size: Size { width: CAPTION_BUTTON, height: self.insets.top } }
                } else {
                    Bounds { origin: point(window.size.width - EDGE_GAP - BUTTON - at as f32 * (BUTTON + 8.0), (self.insets.top - BUTTON) / 2.0), size: Size { width: BUTTON, height: BUTTON } }
                },
            ));
        }
        for (kind, bounds) in &buttons {
            painter.window_button(*kind, *bounds, hovering(bounds) || self.chrome.pressing_button == Some(*kind));
        }
        self.chrome.buttons = buttons;
        let after_buttons = (!starts.is_empty()).then(|| EDGE_GAP + starts.len() as f32 * (BUTTON + 8.0));
        // Mutant: the title starts where it would with no traffic lights measured (78102fce8's bug).
        let after_lights = self.lights.filter(|_| !crate::mutants::mutant("title-on-lights")).map(|end| end + EDGE_GAP);
        // Its app's icon in the middle of the window while its page has drawn nothing, at a launch screen's size,
        // rounded as the Home Screen rounds it.
        if let Some(src) = self.splash.as_ref().filter(|_| splashing) {
            const SIDE: f32 = 96.0;
            let at = Bounds { origin: point((window.size.width - SIDE) / 2.0, (window.size.height - SIDE) / 2.0), size: Size { width: SIDE, height: SIDE } };
            painter.picture(src, at, SIDE * 0.225);
        }
        let title = self.title.as_ref().map(|title| {
            let start = edge.or(after_buttons).or(after_lights).unwrap_or(title.start);
            (start, painter.title(title, start, self.insets.top))
        });
        self.chrome.title = title.map(|(start, end)| Bounds { origin: point(start, 0.0), size: Size { width: end - start, height: self.insets.top } });
        let title = title.map(|(_, end)| end);
        // The page's top bar starts after it, and ends before the buttons at the end, which it's laid out again for
        // once either moves.
        let start = title.map_or(0, |end| (end + 12.0).ceil() as u16);
        let end = match (ends.len(), cfg!(windows)) {
            (0, _) => 0,
            (count, true) => (count as f32 * CAPTION_BUTTON).ceil() as u16,
            (count, false) => (EDGE_GAP + count as f32 * (BUTTON + 8.0) + 4.0).ceil() as u16,
        };
        if (start, end) != (self.chrome.title_start, self.chrome.title_end) {
            (self.chrome.title_start, self.chrome.title_end) = (start, end);
            self.again = true;
        }
        self.chrome.action = self.notice.as_ref().zip(notice_at).and_then(|(notice, at)| painter.notice(notice, at, self.insets, self.chrome.action.as_ref().is_some_and(hovering) || keyed(NOTICE_ACTION)));
        // The rail's line, over everything: dark over a light page and light over a dark one, as iOS's home
        // indicator is, the page's own label colour.
        if let Some(line) = line {
            painter.quad(line, ContentMask::from(window), colour_token("label", conditions), Edges::default(), Hsla::default(), Corners::all(line.size.width / 2.0), false, 1.0);
        }
        // Its tip, over that, wherever the rail is on the window, even as the window moves.
        self.chrome.tip = self.tip.filter(|_| self.rail && !self.layer).map(|tip| painter.tip(tip, self.insets.right, line, self.chrome.pressing_tip));
        let Placing { placed, rects, tab_order, intersections, drag_regions, kept_regions, glass, modal, framed } = placing;
        (self.chrome.glass, self.chrome.drag_regions, self.chrome.kept_regions) = (glass, drag_regions, kept_regions);
        // Cut where something moves on its own (`Segment`), it's kept in parts to draw again without what didn't move.
        let mut segments = std::mem::take(&mut painter.segments);
        if !segments.is_empty() {
            segments.push(Segment::Still(std::mem::take(&mut *painter.scene)));
            put_together(&segments, scale, painter.scene);
        }
        self.segments = segments;
        self.held = painter.held;
        self.moved = plan.moving.clone();
        Drawing { placing: Some(Places { placed, tab_order, rects }), animating: painter.animating, softened: painter.softened, modal, wanted: painter.wanted, intersections, framed }
    }

    /// Draws a frame where only what its keyframes move moved, each a part painted the frame before (`Live`), as a
    /// compositor draws one that only moves its layers: each of them styled and painted again where it is now, the rest
    /// of the window drawn as it was kept (`segments`), and what's placed for the pointer and the window placed again.
    /// Nothing is laid out again. → what the painter found as it drew.
    fn repaint(&mut self, plan: &Plan, text: &mut TextSystem, atlas: &Atlas, scene: &mut Scene) -> Drawing {
        let mut segments = std::mem::take(&mut self.segments);
        let (stretched, handles) = (self.stretched(), self.handles_on());
        let mut painter = painter!(self, plan, text, atlas, scene, stretched, handles);
        // What follows a timeline is styled again after what leads it, as `draw` styles it.
        let restyle = |painter: &mut Painter, ids: Vec<Id>| {
            for id in ids {
                if let Some(kept) = painter.layout.kept.get(&id) {
                    let (inherited, state) = (kept.inherited, kept.state);
                    painter.restyle(id, inherited, state, false);
                }
            }
        };
        restyle(&mut painter, plan.moving.iter().copied().collect());
        let behind = painter.transitions.behind();
        restyle(&mut painter, behind);
        // Mutant: what moves drawn as the frame before painted it, the rest kept too, so it stands still.
        for segment in segments.iter_mut().filter(|_| !crate::mutants::mutant("live-kept")) {
            if let Segment::Live(live) = segment {
                painter.repaint(live);
            }
        }
        put_together(&segments, plan.scale, painter.scene);
        // A surface in what's kept is drawn from what it painted before; one in a part painted again, as it was then.
        for surfaced in self.surfaces.drawn.values_mut() {
            *surfaced = Surfaced::Kept;
        }
        let repainted = std::mem::take(&mut painter.surfaces.drawn);
        self.cost.surfaces_painted += repainted.values().filter(|surfaced| **surfaced != Surfaced::Kept).count() as u32;
        self.surfaces.drawn.extend(repainted);
        // Only they're placed again, where each was placed; all of it where one placed more or less than it did.
        let lives: HashSet<Id> = segments.iter().filter_map(|segment| if let Segment::Live(live) = segment { Some(live.id) } else { None }).collect();
        let again = lives.iter().all(|id| self.marks.contains_key(id)).then(|| placer(&mut painter, plan, self.panel, &lives).again(&self.marks, &mut self.placed, &mut self.rects, (&mut self.chrome.drag_regions, &mut self.chrome.kept_regions, &mut self.chrome.glass))).flatten();
        let (placing, modal, intersections, framed) = match again {
            Some(again) => (None, None, again.intersections, again.framed),
            None => {
                let root = painter.layout.kept[&0].node;
                let (Placing { placed, rects, tab_order, intersections, drag_regions, kept_regions, glass, modal, framed }, marks) = place(&mut painter, root, plan, self.panel);
                (self.chrome.glass, self.chrome.drag_regions, self.chrome.kept_regions, self.marks) = (glass, drag_regions, kept_regions, marks);
                (Some(Places { placed, tab_order, rects }), modal, intersections, framed)
            }
        };
        let drawing = Drawing { placing, animating: painter.animating, softened: painter.softened, modal, wanted: painter.wanted, intersections, framed };
        self.held = painter.held;
        self.segments = segments;
        drawing
    }

    /// Keeps what the frame drew, for the pointer, the keyboard, the inspector and the window: where each frame's page
    /// is, the pictures to fetch, what's under the pointer and Tab's order. → where each node listening for
    /// `intersection` is near the window.
    fn keep(&mut self, drawn: Drawing, plan: &Plan) -> Vec<(Id, bool)> {
        let Drawing { placing, animating, softened, modal, wanted, intersections, framed } = drawn;
        // Each frame's page is drawn in the room it had now from the next frame, if that's changed.
        for (id, rect) in framed {
            if let Some(child) = self.frames.get_mut(&id) {
                self.again |= child.rect.size != rect.size;
                child.rect = rect;
            }
        }
        // What it wanted to draw that's by an address is fetched by its window, once; with nothing to fetch it, it
        // isn't found.
        for src in wanted {
            if !self.fetched.contains_key(&src) && !self.fetching.contains(&src) {
                match self.fetch.as_mut() {
                    Some(fetch) => {
                        fetch(&src);
                        self.fetching.insert(src);
                    }
                    None => drop(self.fetched.insert(src, None)),
                }
            }
        }
        let moving = self.transitions.finish(plan.now);
        for id in self.transitions.settled() {
            if self.tree.nodes.get(&id).is_some_and(|node| node.listens("dragtransitionend")) {
                self.tell(id, "dragtransitionend", json!({}));
            }
        }
        // Told twice: as it all but arrives, what waits for it to land (a caption) shows, and at rest, what takes its
        // place there (an icon handed back) does, unseen.
        for (ids, rest) in [(self.transitions.ended(), false), (self.transitions.arrived(), true)] {
            for id in ids {
                if self.tree.nodes.get(&id).is_some_and(|node| node.listens("transitionend")) {
                    self.tell(id, "transitionend", json!({"rest": rest}));
                }
            }
        }
        // What's going is gone once nothing in it is on its way, having been drawn going: a loop in it (a spinner's
        // `animation`) never arrives, so it doesn't hold it.
        // Mutant: a loop in what's going holding it, as it did.
        let still: Vec<Id> = if crate::mutants::mutant("leaving-loop") { self.transitions.moving().into_iter().collect() } else { self.transitions.on_the_way().collect() };
        let gone: Vec<Id> = self.tree.going().filter(|id| self.going.contains(id) && !still.iter().any(|moving| self.within(*moving, *id))).collect();
        for id in gone {
            self.tree.left(id);
            self.again = true;
        }
        self.going = self.tree.going().collect();
        // A frame that placed only its parts painted on their own (`repaint`) placed them where they were: the rest is
        // where it was, and Tab's order as it was.
        if let Some(Places { placed, mut tab_order, rects }) = placing {
            self.placed = placed;
            // A modal dialog holds the keyboard: Tab goes only to what's in it, and it has the keyboard as it appears.
            // What's inert, or in what is, Tab passes over.
            if let Some(modal) = modal {
                tab_order.retain(|id| self.within(*id, modal));
            }
            tab_order.retain(|id| !self.tree.inert(*id));
            // In the tree's order, as the DOM's Tab goes, however it was drawn (what's positioned is drawn after its flow).
            let reached: HashSet<Id> = tab_order.drain(..).collect();
            tab_order.extend(self.tree.preorder(0).filter(|id| reached.contains(id)));
            // The window's own notice action comes first, as it's first in it, unless a modal holds the keyboard.
            if modal.is_none() && self.chrome.action.is_some() {
                tab_order.insert(0, NOTICE_ACTION);
            }
            self.focus.tab_order = tab_order;
            // Mutant: where each node was drawn the frame before, as the inspector says it, a frame stale.
            let stale = std::mem::replace(&mut self.rects, rects);
            if crate::mutants::mutant("stale-rect") {
                let now = std::mem::replace(&mut self.rects, stale);
                for (id, rect) in now {
                    self.rects.entry(id).or_insert(rect);
                }
            }
        }
        // A frame that drew a layer carried along from its picture, moved by a fraction of a pixel or grown, is followed
        // by one that draws it as it is, as Core Animation's last frame of an animation is its model's: once nothing
        // moved, it stayed softer than drawn at rest (the App Library after a wheel's spin, 23 Nov). (Mutant: none.)
        self.animating = animating || moving || self.coasting() || (softened && !crate::mutants::mutant("rest-undrawn"));
        intersections
    }

    /// What's told of where things landed: what a still pointer is over now, as a browser finds again after layout;
    /// where each node listening for `layout` is; and whether each listening for `intersection` is near the window.
    fn tell_placed(&mut self, intersections: Vec<(Id, bool)>, scrolled: Option<f64>) {
        // What took the keyboard as its page said so (`autofocus`) is scrolled into view once it's drawn, as a browser's
        // `focus()` does it, which is how the arrow keys on a list's rows go on past what shows.
        if let Some(id) = self.focus.reveal.take() {
            if self.reveal(id) {
                self.changed();
                self.again = true;
            }
        }
        self.ask_lists(self.painted.0.height);
        // What moved under a pointer that's still is what it's over now, as a browser finds again after layout; what
        // scrolled under it, once it's stopped a moment (`hover_after`), so a wheel's notches move what's drawn rather
        // than lighting each row they pass under it, which drew each again.
        if let Some(now) = scrolled {
            self.hover_after = Some(now + HOVER_AFTER_SCROLL);
        } else if let Some(at) = self.pointer.filter(|_| !self.touch && self.hover_after.is_none()) {
            let before = self.states.hovered.clone();
            self.hover(at);
            self.again |= self.states.hovered != before;
        }
        // Where each node that listens for `layout` is, as its layout settles and whenever where the layout puts it in
        // the window changes, its size or its place (what it's in moved, the window grew), as React Native's `onLayout`
        // and a browser's `getBoundingClientRect` have it, not as a scroll or its own move draws it elsewhere; again as it
        // shows after it wasn't drawn, as a browser's ResizeObserver tells an element shown after `display: none` (a
        // menu's items, kept unseen while it's closed, measured as it opens); and as it starts listening again, as a
        // ResizeObserver tells what it's just been asked to observe. Told only of its size, a popover Help's key opened
        // under the tips' ? opened where the ? was before its window grew (Andre's Mac's launcher, 23 Nov).
        let (rects, tree) = (&self.rects, &self.tree);
        self.laid_out.retain(|id, _| rects.get(id).is_some() && tree.nodes.get(id).is_some_and(|node| node.listens("layout")));
        let listening: Vec<(Id, Rect, [f32; 4])> = self
            .tree
            .laid_out()
            .filter_map(|id| Some((id, *self.rects.get(&id)?, self.laid_place(id)?)))
            .filter(|(id, _, place)| self.laid_out.get(id) != Some(place))
            .collect();
        for (id, rect, place) in listening {
            self.laid_out.insert(id, place);
            // Its size is as it's laid out, as a ResizeObserver's `contentRect` and React Native's `onLayout` have it, never as
            // a transform scales it: a popover opening at 97% told its tips' deck its width at 97%, and the deck slid by that.
            self.tell(id, "layout", json!({"rect": {"x": rect.x, "y": rect.y, "width": place[2], "height": place[3]}}));
            self.again = true;
        }
        // Whether each node that listens for `intersection` is near the window, as it's first laid out and whenever
        // that changes.
        self.intersecting.retain(|id, _| self.tree.nodes.contains_key(id));
        // How far what scrolled had scrolled goes with it: a sheet opened and shut left its entry each time.
        if !crate::mutants::mutant("scrolled-kept") {
            self.scrolled.retain(|id, _| self.tree.nodes.contains_key(id));
        }
        for (id, near) in intersections {
            if self.intersecting.insert(id, near) != Some(near) {
                self.tell(id, "intersection", json!({"isIntersecting": near}));
                self.again = true;
            }
        }
    }

    /// Where the layout puts node `id` in the window, unscrolled and unmoved by any transform: its left, top, width and
    /// height. (Mutant: its size alone, as it was.)
    fn laid_place(&self, id: Id) -> Option<[f32; 4]> {
        let taffy = &self.layout.taffy;
        let mut node = self.layout.kept.get(&id)?.node;
        let laid = taffy.layout(node).ok()?;
        if crate::mutants::mutant("layout-size") {
            return Some([0.0, 0.0, laid.size.width, laid.size.height]);
        }
        let mut at = laid.location;
        while let Some(parent) = taffy.parent(node) {
            let location = taffy.layout(parent).ok()?.location;
            (at.x, at.y, node) = (at.x + location.x, at.y + location.y, parent);
        }
        Some([at.x, at.y, laid.size.width, laid.size.height])
    }

    /// Whether what it did as it painted (a dialog taking the keyboard) changed it, so it's painted again.
    pub fn take_again(&mut self) -> bool {
        std::mem::take(&mut self.again) || self.animating
    }
}

/// Where what `painter` painted from `root` is, for the pointer, Tab and the window, from the layout as painted, and
/// where each part it painted on its own was placed (`Mark`).
fn place(painter: &mut Painter, root: NodeId, plan: &Plan, panel: Option<Panel>) -> (Placing, HashMap<Id, Mark>) {
    let lives: HashSet<Id> = painter.segments.iter().filter_map(|segment| if let Segment::Live(live) = segment { Some(live.id) } else { None }).collect();
    placer(painter, plan, panel, &lives).place(root)
}

/// What places what `painter` painted, its parts painted on their own (`lives`) each marked.
fn placer<'a>(painter: &'a mut Painter, plan: &'a Plan, panel: Option<Panel>, lives: &'a HashSet<Id>) -> Placer<'a> {
    let window = plan.window;
    Placer {
        tree: painter.tree,
        layout: painter.layout,
        text: painter.text,
        transitions: painter.transitions,
        time: plan.now,
        scrolled: painter.scrolled,
        stretched: &painter.stretched,
        drawn: painter.drawn,
        layered: &plan.layered,
        window,
        scale: plan.scale,
        panel,
        out: Placing::default(),
        near: Bounds { origin: point(-window.size.width / 2.0, -window.size.height / 2.0), size: Size { width: window.size.width * 2.0, height: window.size.height * 2.0 } },
        turn: TransformationMatrix::unit(),
        stacked: Default::default(),
        path: Vec::new(),
        lives,
        marks: HashMap::new(),
        marking: None,
    }
}

/// Lays `layout` out from `root` in `available`, measuring a text's words and an input's lines with `text`, as CSS
/// sizes what has nothing in it: its style's size, or its padding and border around what it measures.
fn lay_out(layout: &mut Retained, text: &mut TextSystem, root: NodeId, available: taffy::geometry::Size<AvailableSpace>) -> Result<(), taffy::TaffyError> {
    layout.taffy.compute_layout_with_measure(root, available, |input, _, leaf, style| {
        // `space` is the room for its content, inside its padding and border.
        taffy::compute_leaf_layout(input, style, |_, _| 0.0, |_, space| {
            let Some(Leaf { measure: Some(measure), .. }) = leaf else {
                return taffy::geometry::Size::ZERO;
            };
            let width = match space.width {
                AvailableSpace::Definite(width) => Some(width),
                AvailableSpace::MinContent => Some(0.0),
                AvailableSpace::MaxContent => None,
            };
            let size = match measure {
                // A text with no words has no lines, so it's no taller than its padding, as CSS lays out a block
                // with nothing in it: a row's heading that isn't there leaves no line above its text.
                Measure::Text { words, .. } if words.is_empty() => Size { width: 0.0, height: 0.0 },
                Measure::Text { words, runs, text: style, lines } => text.paragraph(words, &style.style, runs, width.filter(|_| style.wrap), *lines).size(),
                Measure::Input { words, text: style, multiline } => {
                    let paragraph = text.paragraph(words, &style.style, &[], multiline.then_some(width).flatten(), None);
                    Size { width: if *multiline { paragraph.size().width } else { 0.0 }, height: paragraph.size().height }
                }
                Measure::Frame { height } => Size { width: width.unwrap_or(300.0), height: height.unwrap_or(150.0) },
            };
            taffy::geometry::Size { width: size.width.ceil(), height: size.height }
        })
    })
}

/// Paints a screen that says only `words`, in the middle, in the muted colour, as a page's empty state does.
pub(crate) fn paint_message(words: &str, appearance: Appearance, size: Size<Pixels>, scale: f32, text: &mut TextSystem, atlas: &Atlas, scene: &mut Scene) {
    scene.clear();
    message(words, appearance, size, scale, text, atlas, scene);
    scene.finish();
}

/// What `paint_message` paints, in a scene that's finished after.
fn message(words: &str, appearance: Appearance, size: Size<Pixels>, scale: f32, text: &mut TextSystem, atlas: &Atlas, scene: &mut Scene) {
    // A host's own message, in a computer's size: it has no window's conditions.
    let conditions = Conditions { dark: appearance == Appearance::Dark, ..Conditions::default() };
    let (body, background) = Text::root(conditions);
    let window = Bounds { origin: point(0.0, 0.0), size: Size { width: size.width.0, height: size.height.0 } };
    let mask = ContentMask::from(window.scale_to(scale));
    scene.insert_primitive(Quad {
        order: 0,
        border_style: Default::default(),
        bounds: window.scale_to(scale),
        content_mask: mask,
        background: background.unwrap_or_default(),
        border_color: Hsla::default(),
        corner_radii: Corners::default(),
        border_widths: Edges::default(),
        transformation: TransformationMatrix::unit(),
    });
    let width = (window.size.width - 32.0).max(1.0);
    let paragraph = text.paragraph(words, &body.style, &[], Some(width), None);
    let top = (window.size.height - paragraph.size().height) / 2.0;
    let muted = colour_token("secondary-label", conditions);
    let _ = text.paint(&paragraph, 0..usize::MAX, point(px(16.0), px(top)), width, 0.5, &|_| muted, scale, 1.0, mask, TransformationMatrix::unit(), atlas, scene);
}

/// Paints a window whose page isn't there yet, `opened` ago, as iOS's launch screen is: the app's background, and once
/// a quick page would have shown (`quiet`), the UI library's `Status`, a spinner over "Loading", fading in over `fades`,
/// so a page that's there by then shows none (Andre, 20 Nov). Its spinner turns once a second, as `spin` in
/// core/ui/src/tokens.ts.
#[allow(clippy::too_many_arguments)]
pub(crate) fn paint_loading(opened: Duration, quiet: Duration, fades: Duration, appearance: Appearance, size: Size<Pixels>, scale: f32, text: &mut TextSystem, atlas: &Atlas, scene: &mut Scene) {
    scene.clear();
    message("", appearance, size, scale, text, atlas, scene);
    let t = (opened.saturating_sub(quiet).as_secs_f32() / fades.as_secs_f32()).min(1.0);
    let opacity = t * t * (3.0 - 2.0 * t);
    if opacity <= 0.0 {
        return scene.finish();
    }
    let conditions = Conditions { dark: appearance == Appearance::Dark, ..Conditions::default() };
    let table = crate::tokens::table();
    let (icon, gap) = (table.length("icon", conditions).unwrap_or(16.0), table.length("grid-2", conditions).unwrap_or(8.0));
    let (_, label) = chrome_type(conditions);
    let paragraph = text.paragraph("Loading", &label, &[], None, None);
    let top = (size.height.0 - icon - gap - paragraph.size().height) / 2.0;
    let mask = ContentMask::from(Bounds { origin: point(0.0, 0.0), size: Size { width: size.width.0, height: size.height.0 } }.scale_to(scale));
    let spinner = Bounds { origin: point((size.width.0 - icon) / 2.0, top), size: Size { width: icon, height: icon } };
    let device = Size { width: (icon * scale).round() as u32, height: (icon * scale).round() as u32 };
    let grey = colour_token("secondary-label", conditions);
    let (key, draw) = path("M12 3a9 9 0 1 0 9 9", "0 0 24 24", device, None, Some(grey), 2.0 * scale);
    if let Some(tile) = pictures::drawn(atlas, &key, draw) {
        let centre = [(spinner.origin.x + icon / 2.0) * scale, (spinner.origin.y + icon / 2.0) * scale];
        scene.insert_primitive(PolychromeSprite {
            order: 0,
            pad: 0,
            grayscale: 0,
            opacity,
            bounds: spinner.scale_to(scale),
            content_mask: mask.clone(),
            corner_radii: Corners::default(),
            tile,
            transformation: TransformationMatrix::rotation(opened.as_secs_f32().fract() * 360.0, centre),
        });
    }
    let colour = colour_token("label", conditions);
    let colour = Hsla { a: colour.a * opacity, ..colour };
    let left = (size.width.0 - paragraph.size().width) / 2.0;
    let _ = text.paint(&paragraph, 0..usize::MAX, point(px(left), px(top + icon + gap)), paragraph.size().width, 0.0, &|_| colour, scale, 1.0, mask, TransformationMatrix::unit(), atlas, scene);
    scene.finish();
}

/// What a frame draws, as `Screen::plan` worked it out: the conditions, the window and its scale, the time on the
/// page's clock and whether the caret shows; whether everything is styled again, or what changed, is moving or is in
/// or around either; and what's drawn from its layer.
struct Plan {
    conditions: Conditions,
    window: Bounds<f32>,
    scale: f32,
    now: f64,
    caret: bool,
    everything: bool,
    changed: HashSet<Id>,
    moving: HashSet<Id>,
    below: HashSet<Id>,
    layered: HashSet<Id>,
    /// What only its keyframes move, each painted as a part of its own (`Live`).
    livable: HashSet<Id>,
    /// Something scrolled since the frame before.
    scrolled: bool,
    /// Only what its keyframes move changed, each in a part painted the frame before, so only they're painted again.
    partial: bool,
}

/// What the painter found as it drew a frame (`Screen::draw`): what takes the pointer and the
/// keyboard, where each node is, whether anything moves by itself, the topmost modal, the pictures it wants fetched,
/// what's near the window and where each frame's page is.
struct Drawing {
    placing: Option<Places>,
    animating: bool,
    softened: bool,
    modal: Option<Id>,
    wanted: Vec<String>,
    intersections: Vec<(Id, bool)>,
    framed: Vec<(Id, Bounds<f32>)>,
}

/// What takes the pointer, Tab's order as drawn and where each node is, as a frame placed them all (`Placing`).
struct Places {
    placed: Vec<(Id, Placed)>,
    tab_order: Vec<Id>,
    rects: Rects,
}

#[derive(PartialEq)]
pub(super) struct Seen {
    size: (Size<f32>, f32),
    conditions: Conditions,
    states: States,
    pub(super) scrolled: HashMap<Id, Point<f32>>,
    pub(super) stretched: std::collections::BTreeMap<Id, Point<f32>>,
    fields: Vec<(Id, String, editing::Value, Option<(usize, f32)>, bool)>,
    pub(super) caret: bool,
    /// The input, or the text that isn't one, a finger's selection shows its handles in.
    handles: Option<Id>,
    hovering: bool,
    notice: Option<(String, Option<String>)>,
    title: Option<(String, f32)>,
    splash: bool,
    panel: Option<(f32, bool)>,
    /// Where the rail's line shows, if it does.
    line: Option<Bounds<f32>>,
    tip: Option<Tip>,
    fetched: usize,
    decoded: u64,
    /// How many of its videos' frames are in their tiles: one more draws the window again, what's kept as it was.
    #[cfg(not(target_arch = "wasm32"))]
    videos: u64,
    /// Each frame's page's frame, as it was drawn.
    frames: std::collections::BTreeMap<Id, u64>,
}
