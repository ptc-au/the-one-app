//! A node a pointer or a finger drags, as Motion's `drag` has it: pressed and moved past a few points, it follows the
//! pointer here one to one from there, as UIScrollView's pan does once it's recognised (nothing jumps the few points),
//! where the input arrives, with no turn of its page's JS between, along the way its `drag` says ("x", "y", or `true`,
//! both), held in by `dragConstraints` (pixels it may go up, left, right and down from where its style puts it) past
//! which it gives as UIScrollView's rubber band against what it's dragged within, as loose as `dragElastic` says (0
//! none, Motion's default 0.5, UIScrollView's 0.55). Let go,
//! its page hears `dragend` once, with how far it went (`offset`) and how fast it was going (`velocity`, pixels a
//! second), and while it's dragged, `drag` as it moves, with how far it's held from where its style puts it (`offset`,
//! its give included), as Motion's `onDrag` says, so what goes with it can (a pager's dots past its last page), and it springs from where it is, at that speed, to where its style puts it, wherever its page moves that
//! meanwhile (`transition::Transitions::release`), and once it's come to rest there, `dragtransitionend`, as Motion's
//! `onDragTransitionEnd`, so what waits for it to settle (a pager's arrows) can.

use serde_json::{Value, json};

use super::{Phase, Screen};
use crate::geometry::{Point, point};
use crate::motion::{rubber_band, rubber_band_slope};
use crate::velocity::Velocity;
use crate::tree::Id;

/// How far a pointer moves before it drags, in points: Motion's three for a mouse, and for a finger, UIScrollView's
/// slop, past which a phone's window decides whether it scrolls instead (`Screen::pans`).
const MOUSE: f32 = 3.0;
const FINGER: f32 = 10.0;

/// How loose a node is past its constraints where its `dragElastic` says nothing: Motion's.
const ELASTIC: f32 = 0.5;

/// A press on a node that drags.
pub(super) struct Drag {
    id: Id,
    along: bool,
    down: bool,
    start: Point<f32>,
    began: bool,
    velocity: Velocity,
}

/// A trackpad's fingers dragging what drags: where they'd be as a finger, and when they last moved (ms on the screen's
/// clock), while they're on it, or, once they've lifted, that what the system scrolls on with is theirs (`lifted`).
#[derive(Default)]
pub(super) enum Trackpad {
    #[default]
    None,
    On(Point<f32>, f64),
    Lifted,
}

/// Which ways node props say it drags: along, down.
fn ways(drag: &Value) -> (bool, bool) {
    match drag {
        Value::String(way) if way == "x" => (true, false),
        Value::String(way) if way == "y" => (false, true),
        Value::Bool(true) => (true, true),
        _ => (false, false),
    }
}

impl Screen {
    /// Whether a trackpad's fingers hold what's dragged: then it's theirs, and the pointer, which doesn't move as they
    /// swipe, neither moves it nor lets it go, as AppKit keeps a swipe's scroll apart from the mouse's moves.
    pub(super) fn swiping(&self) -> bool {
        matches!(self.trackpad, Trackpad::On(..))
    }

    /// Whether the innermost node at `at` that drags, drags the way a finger moved `by`.
    pub(super) fn drags(&self, id: Id, by: Point<f32>) -> Option<bool> {
        let (along, down) = ways(self.tree.nodes.get(&id)?.prop("drag")?);
        if !along && !down {
            return None;
        }
        Some(if by.x.abs() > by.y.abs() { along } else { down })
    }

    /// A press went down at `at` on what's there (`chain`, the innermost first): the innermost that drags may.
    pub(super) fn drag_down(&mut self, chain: &[Id], at: Point<f32>) {
        self.drag = chain.iter().find_map(|id| {
            let (along, down) = ways(self.tree.nodes.get(id)?.prop("drag")?);
            let mut velocity = Velocity::default();
            velocity.add(at, self.input_time());
            (along || down).then_some(Drag { id: *id, along, down, start: at, began: false, velocity })
        });
    }

    /// A finger scrolling what's at `at` by `by` (as `drag_scroll` takes it), now at `finger`: where what it scrolls is
    /// at its start and the finger pulls on past it the way something it's in drags (a sheet pulled down), that takes
    /// the finger from here, as an iPhone's sheet takes the pull of its content scrolled to its top. → whether it did.
    pub fn hand_over(&mut self, at: Point<f32>, by: Point<f32>, finger: Point<f32>) -> bool {
        let along = by.x.abs() > by.y.abs();
        let pulled = if along { by.x } else { by.y };
        if pulled >= 0.0 {
            return false;
        }
        let chain = self.under(at);
        let Some(at_start) = chain.iter().position(|id| {
            self.placed(*id).and_then(|placed| placed.scroll).is_some_and(|(_, _, its_along)| its_along == along)
        }) else {
            return false;
        };
        let scroller = chain[at_start];
        let now = self.scrolled.get(&scroller).copied().unwrap_or(point(0.0, 0.0));
        if (if along { now.x } else { now.y }) > 0.0 {
            return false;
        }
        let Some(id) = chain[at_start + 1..].iter().copied().find(|id| self.drags(*id, by) == Some(true)) else { return false };
        let Some((along, down)) = self.tree.nodes.get(&id).and_then(|node| node.prop("drag")).map(ways) else { return false };
        self.coasts.remove(&scroller);
        let mut velocity = Velocity::default();
        velocity.add(finger, self.input_time());
        self.drag = Some(Drag { id, along, down, start: finger, began: true, velocity });
        if self.tree.nodes.get(&id).is_some_and(|node| node.listens("dragstart")) {
            self.tell(id, "dragstart", json!({"clientX": finger.x, "clientY": finger.y}));
        }
        true
    }

    /// A trackpad scrolled by `delta` at `at`, in `phase`: where the system says when its fingers touch and lift (a
    /// Mac's), they drag what drags under them as a finger's press would, as an iPad's trackpad moves what a finger
    /// does (a launcher's pages swiped with two fingers), from where they touch, the way they go (`delta` is the
    /// scroll's, against the fingers), let go at their speed as they lift; what the system scrolls on with after is
    /// theirs too, so nothing else scrolls by it. → whether they're its, which nothing else hears.
    pub(super) fn drag_wheel(&mut self, at: Point<f32>, delta: Point<f32>, phase: Option<Phase>) -> bool {
        let Some(phase) = phase else { return false };
        if phase.momentum {
            return matches!(self.trackpad, Trackpad::Lifted);
        }
        match (phase.fingers, std::mem::take(&mut self.trackpad)) {
            (Some("began"), _) => {
                let chain = self.under(at);
                self.drag_down(&chain, at);
                if self.drag.is_none() {
                    return false;
                }
                self.trackpad = Trackpad::On(at, self.input_time());
                true
            }
            (Some("changed"), Trackpad::On(was, moved)) => {
                let finger = point(was.x - delta.x, was.y - delta.y);
                self.drag_moved(finger);
                // Gone the other way, they're not its: what scrolls that way, or the page, has them.
                if self.drag.is_none() {
                    return false;
                }
                self.trackpad = Trackpad::On(finger, if delta.x != 0.0 || delta.y != 0.0 { self.input_time() } else { moved });
                true
            }
            // A Mac says its fingers lifted a refresh after they last moved, moving no more (`ended`): they're let go as
            // they last moved, at the speed they had then, springing on from the frame that drew them there, as a
            // finger's lift is taken. Let go as
            // it was said, what they drag stood still for that refresh, then sped on to catch up (a launcher's page
            // swiped at 120 Hz: 16.8 pt a refresh, then 0, then 20).
            (Some(lifted @ ("ended" | "cancelled")), Trackpad::On(was, moved)) => {
                let finger = point(was.x - delta.x, was.y - delta.y);
                self.drag_up(finger, lifted == "cancelled", Some(moved));
                self.trackpad = Trackpad::Lifted;
                true
            }
            _ => false,
        }
    }

    /// The press moved to `at`: past a few points, its node follows it, the way it drags, and gives past its
    /// constraints.
    pub(super) fn drag_moved(&mut self, at: Point<f32>) {
        let (threshold, time) = (if self.touch { FINGER } else { MOUSE }, self.input_time());
        let Some(drag) = self.drag.as_mut() else { return };
        drag.velocity.add(at, time);
        if !drag.began {
            let moved = point(at.x - drag.start.x, at.y - drag.start.y);
            if moved.x.hypot(moved.y) < threshold {
                return;
            }
            // It's dragged only where the press goes mostly its way, as Motion's `dragDirectionLock`: one dragged along
            // isn't moved by a swipe up and down (an owner's pages under a swipe between owners), which is left be.
            if (moved.x.abs() > moved.y.abs() && !drag.along) || (moved.y.abs() > moved.x.abs() && !drag.down) {
                self.drag = None;
                return;
            }
            // It's dragged from where the press crossed the few points, as UIScrollView's pan takes its slop off its
            // translation as it's recognised: nothing jumps them, and the frame that recognises it draws it moved by
            // what's past them, where one dragged from here drew it where it was, the same as the frame before (a
            // tip swiped at 120 Hz).
            // Mutant: dragged from where the press is now, as it was before 858f3fe89.
            let past = if crate::mutants::mutant("drag-from-here") { 1.0 } else { threshold / moved.x.hypot(moved.y) };
            (drag.began, drag.start) = (true, point(drag.start.x + moved.x * past, drag.start.y + moved.y * past));
            // Once it's dragged, it's not pressed.
            self.states.pressed = None;
            let id = drag.id;
            if self.tree.nodes.get(&id).is_some_and(|node| node.listens("dragstart")) {
                self.tell(id, "dragstart", json!({"clientX": at.x, "clientY": at.y}));
            }
        }
        let Some(drag) = self.drag.as_ref() else { return };
        let by = point(if drag.along { at.x - drag.start.x } else { 0.0 }, if drag.down { at.y - drag.start.y } else { 0.0 });
        self.hold_at(by);
    }

    /// Where the device predicts the press is going (iOS's `predictedTouches`, Android's `MotionPredictor`, the web's
    /// `getPredictedEvents`), at `at`, a little after its last move: what's dragged is drawn there, as far ahead of the
    /// last move as the frame takes to show, so it keeps up with the finger. How fast it was going stays the real
    /// moves'.
    pub fn predicted(&mut self, at: Point<f32>) {
        // A press held in a frame is its page's.
        if let Some(frame) = self.captured_frame {
            let local = self.local(frame, at);
            if let Some(child) = self.frames.get_mut(&frame) {
                child.screen.predicted(local);
            }
            return;
        }
        let Some(drag) = self.drag.as_ref().filter(|drag| drag.began) else { return };
        let by = point(if drag.along { at.x - drag.start.x } else { 0.0 }, if drag.down { at.y - drag.start.y } else { 0.0 });
        self.hold_at(by);
    }

    /// The node dragged is held `by` from where it was pressed, as its constraints let it, giving past them as a
    /// rubber band.
    fn hold_at(&mut self, by: Point<f32>) {
        let Some(id) = self.drag.as_ref().map(|drag| drag.id) else { return };
        let Some((shown, _)) = self.given(id, by) else { return self.drag = None };
        self.transitions.hold(id, shown);
        self.changed();
        if self.tree.nodes.get(&id).is_some_and(|node| node.listens("drag")) {
            self.tell(id, "drag", json!({"offset": {"x": shown.x, "y": shown.y}}));
        }
    }

    /// Where node `id` is drawn held `by` from where it was pressed, as its constraints let it, giving past them as a
    /// rubber band, and how far it moves there for each point the press does, each way. → none where it's gone.
    fn given(&self, id: Id, by: Point<f32>) -> Option<(Point<f32>, Point<f32>)> {
        let node = self.tree.nodes.get(&id)?;
        let constraints = node.prop("dragConstraints");
        let bound = |side: &str| constraints.and_then(|constraints| constraints[side].as_f64()).map(|px| px as f32);
        let elastic = node.prop("dragElastic").and_then(Value::as_f64).map_or(ELASTIC, |elastic| elastic as f32);
        // As stretchy as UIScrollView's against its bounds: what it's dragged within, as a pager's strip is the window.
        let within = self.tree.parent(id).and_then(|parent| self.rects.get(&parent)).or(self.rects.get(&id));
        let size = within.map_or((0.0, 0.0), |rect| (rect.width, rect.height));
        let give = |by: f32, least: Option<f32>, most: Option<f32>, size: f32| match (least.map(|least| -least), most) {
            (Some(least), _) if by < least => (least + rubber_band(by - least, size, elastic), rubber_band_slope(by - least, size, elastic)),
            (_, Some(most)) if by > most => (most + rubber_band(by - most, size, elastic), rubber_band_slope(by - most, size, elastic)),
            _ => (by, 1.0),
        };
        let ((x, along), (y, down)) = (give(by.x, bound("left"), bound("right"), size.0), give(by.y, bound("top"), bound("bottom"), size.1));
        Some((point(x, y), point(along, down)))
    }

    /// The press came up at `at`, or the system took it (`cancelled`): a node dragged is let go, springing on at the
    /// speed it had, its page told how far it went and how fast; as it lifted where the system says so late
    /// (`lifted`, a trackpad's), otherwise now.
    pub(super) fn drag_up(&mut self, at: Point<f32>, cancelled: bool, lifted: Option<f64>) {
        let Some(mut drag) = self.drag.take().filter(|drag| drag.began) else { return };
        // Lifted late, it springs on from the frame that last drew it held there, so the next is a refresh of its
        // spring on: from its last move, which that frame drew a refresh after it came, the next frame drew two
        // refreshes' worth of spring in one (a card swiped past its end at 120 Hz: 2.4 pt a refresh, then 0.1).
        let painted = self.painted_at.map(|at| crate::platform::time_at(self.js.clock(), at));
        let (time, now) = lifted.map_or_else(|| (self.input_time(), self.js.clock().now()), |lifted| (lifted, painted.map_or(lifted, |painted| painted.max(lifted))));
        drag.velocity.add(at, time);
        let going = if cancelled { point(0.0, 0.0) } else { drag.velocity.get(time) };
        let velocity = point(if drag.along { going.x } else { 0.0 }, if drag.down { going.y } else { 0.0 });
        let answers = self.tree.nodes.get(&drag.id).is_some_and(|node| node.listens("dragend"));
        // It springs on from the speed it was drawn going, which a rubber band past its constraints gives less of than
        // the press, as UIScrollView's stretch does: at the press's, it sped up as it was let go (3.4 pt a refresh, then
        // 6.9). Its page hears the press's, as Motion's `dragend` says it.
        let by = point(if drag.along { at.x - drag.start.x } else { 0.0 }, if drag.down { at.y - drag.start.y } else { 0.0 });
        let slope = self.given(drag.id, by).map_or(point(1.0, 1.0), |(_, slope)| slope);
        self.transitions.release(drag.id, point(velocity.x * slope.x, velocity.y * slope.y), now, !answers, self.reduced_motion);
        self.changed();
        if answers {
            let offset = json!({"x": if drag.along { at.x - drag.start.x } else { 0.0 }, "y": if drag.down { at.y - drag.start.y } else { 0.0 }});
            let rect = self.rects.get(&drag.id).map(|rect| json!({"x": rect.x, "y": rect.y, "width": rect.width, "height": rect.height}));
            self.tell(drag.id, "dragend", json!({"clientX": at.x, "clientY": at.y, "rect": rect, "offset": offset, "velocity": {"x": velocity.x, "y": velocity.y}, "canceled": cancelled}));
            // It springs once its page has had its turn with that (`pump`).
            self.letting_go = Some((drag.id, self.js.sent()));
        }
    }
}
