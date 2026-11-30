// Copied from Zed's GPUI (github.com/zed-industries/zed, crates/gpui/src/geometry.rs and crates/gpui/src/color.rs) at
// commit 69e2130295c2649963eb639fc70b4f2ee8ea1624 (gpui 0.2.2 on crates.io), and cut down for the native host: the
// units, points, sizes, bounds, corners, edges and colours its scene and renderer use, with the layout the shaders
// read (`#[repr(C)]`).
// Copyright 2022 - 2025 Zed Industries, Inc. Licensed under the Apache License, Version 2.0
// (clients/app/renderer/LICENSE-APACHE); this file is changed from the original.

use std::fmt::Debug;
use std::ops::{Add, AddAssign, Div, Mul, Neg, Sub, SubAssign};

/// A length in logical pixels, as a page's CSS pixels are.
#[derive(Clone, Copy, Default, Debug, PartialEq, PartialOrd)]
#[repr(transparent)]
pub struct Pixels(pub f32);

/// A length in pixels on the screen: logical pixels times the window's scale.
#[derive(Clone, Copy, Default, Debug, PartialEq, PartialOrd)]
#[repr(transparent)]
pub struct ScaledPixels(pub f32);

/// A whole number of the device's pixels, as a texture is measured.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(transparent)]
pub struct DevicePixels(pub i32);

pub const fn px(pixels: f32) -> Pixels {
    Pixels(pixels)
}

impl Pixels {
    pub const ZERO: Pixels = Pixels(0.0);
    pub fn scale(self, factor: f32) -> ScaledPixels {
        ScaledPixels(self.0 * factor)
    }
    pub fn max(self, other: Pixels) -> Pixels {
        Pixels(self.0.max(other.0))
    }
    pub fn min(self, other: Pixels) -> Pixels {
        Pixels(self.0.min(other.0))
    }
}

impl From<Pixels> for f32 {
    fn from(pixels: Pixels) -> f32 {
        pixels.0
    }
}
impl From<f32> for Pixels {
    fn from(pixels: f32) -> Pixels {
        Pixels(pixels)
    }
}
impl From<i32> for DevicePixels {
    fn from(pixels: i32) -> DevicePixels {
        DevicePixels(pixels)
    }
}
impl From<DevicePixels> for i32 {
    fn from(pixels: DevicePixels) -> i32 {
        pixels.0
    }
}
impl From<DevicePixels> for u32 {
    fn from(pixels: DevicePixels) -> u32 {
        pixels.0 as u32
    }
}
impl From<u32> for DevicePixels {
    fn from(pixels: u32) -> DevicePixels {
        DevicePixels(pixels as i32)
    }
}
impl From<DevicePixels> for ScaledPixels {
    fn from(pixels: DevicePixels) -> ScaledPixels {
        ScaledPixels(pixels.0 as f32)
    }
}

macro_rules! arithmetic {
    ($unit:ident, $inner:ty) => {
        impl Add for $unit {
            type Output = $unit;
            fn add(self, other: $unit) -> $unit {
                $unit(self.0 + other.0)
            }
        }
        impl Sub for $unit {
            type Output = $unit;
            fn sub(self, other: $unit) -> $unit {
                $unit(self.0 - other.0)
            }
        }
        impl AddAssign for $unit {
            fn add_assign(&mut self, other: $unit) {
                self.0 = self.0 + other.0;
            }
        }
        impl SubAssign for $unit {
            fn sub_assign(&mut self, other: $unit) {
                self.0 = self.0 - other.0;
            }
        }
        impl Mul<$inner> for $unit {
            type Output = $unit;
            fn mul(self, factor: $inner) -> $unit {
                $unit(self.0 * factor)
            }
        }
        impl Div<$inner> for $unit {
            type Output = $unit;
            fn div(self, factor: $inner) -> $unit {
                $unit(self.0 / factor)
            }
        }
        impl Neg for $unit {
            type Output = $unit;
            fn neg(self) -> $unit {
                $unit(-self.0)
            }
        }
        impl Half for $unit {
            fn half(&self) -> $unit {
                $unit(self.0 / (2 as $inner))
            }
        }
    };
}
arithmetic!(Pixels, f32);
arithmetic!(ScaledPixels, f32);
arithmetic!(DevicePixels, i32);

/// Half of a value, as the bounds tree measures a box's perimeter.
pub trait Half {
    fn half(&self) -> Self;
}
impl Half for f32 {
    fn half(&self) -> f32 {
        self / 2.0
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Hash)]
#[repr(C)]
pub struct Point<T> {
    pub x: T,
    pub y: T,
}

pub const fn point<T>(x: T, y: T) -> Point<T> {
    Point { x, y }
}

impl<T> Point<T> {
    pub const fn new(x: T, y: T) -> Point<T> {
        Point { x, y }
    }
    pub fn map<U>(self, f: impl Fn(T) -> U) -> Point<U> {
        Point { x: f(self.x), y: f(self.y) }
    }
}
impl Point<Pixels> {
    pub fn scale(&self, factor: f32) -> Point<ScaledPixels> {
        Point { x: self.x.scale(factor), y: self.y.scale(factor) }
    }
}
impl<T: Add<Output = T>> Add for Point<T> {
    type Output = Point<T>;
    fn add(self, other: Point<T>) -> Point<T> {
        Point { x: self.x + other.x, y: self.y + other.y }
    }
}
impl<T: Sub<Output = T>> Sub for Point<T> {
    type Output = Point<T>;
    fn sub(self, other: Point<T>) -> Point<T> {
        Point { x: self.x - other.x, y: self.y - other.y }
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Hash)]
#[repr(C)]
pub struct Size<T> {
    pub width: T,
    pub height: T,
}

pub const fn size<T>(width: T, height: T) -> Size<T> {
    Size { width, height }
}

impl<T> Size<T> {
    pub fn map<U>(self, f: impl Fn(T) -> U) -> Size<U> {
        Size { width: f(self.width), height: f(self.height) }
    }
}
impl<T: PartialOrd + Clone> Size<T> {
    pub fn max(&self, other: &Size<T>) -> Size<T> {
        let pick = |a: &T, b: &T| if a >= b { a.clone() } else { b.clone() };
        Size { width: pick(&self.width, &other.width), height: pick(&self.height, &other.height) }
    }
}
impl Size<Pixels> {
    pub fn scale(&self, factor: f32) -> Size<ScaledPixels> {
        Size { width: self.width.scale(factor), height: self.height.scale(factor) }
    }
}

/// A rectangle: where its top left corner is, and its size.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Hash)]
#[repr(C)]
pub struct Bounds<T> {
    pub origin: Point<T>,
    pub size: Size<T>,
}

impl<T> Bounds<T>
where
    T: Clone + Copy + Default + Debug + PartialOrd + Add<Output = T> + Sub<Output = T>,
{
    pub fn new(origin: Point<T>, size: Size<T>) -> Bounds<T> {
        Bounds { origin, size }
    }

    pub fn from_corners(top_left: Point<T>, bottom_right: Point<T>) -> Bounds<T> {
        Bounds { origin: top_left, size: Size { width: bottom_right.x - top_left.x, height: bottom_right.y - top_left.y } }
    }

    pub fn bottom_right(&self) -> Point<T> {
        Point { x: self.origin.x + self.size.width, y: self.origin.y + self.size.height }
    }

    pub fn intersects(&self, other: &Bounds<T>) -> bool {
        let (a, b) = (self.bottom_right(), other.bottom_right());
        self.origin.x < b.x && other.origin.x < a.x && self.origin.y < b.y && other.origin.y < a.y
    }

    pub fn intersect(&self, other: &Bounds<T>) -> Bounds<T> {
        let max = |a: T, b: T| if a > b { a } else { b };
        let min = |a: T, b: T| if a < b { a } else { b };
        let (a, b) = (self.bottom_right(), other.bottom_right());
        let origin = Point { x: max(self.origin.x, other.origin.x), y: max(self.origin.y, other.origin.y) };
        let corner = Point { x: min(a.x, b.x), y: min(a.y, b.y) };
        let corner = Point { x: max(corner.x, origin.x), y: max(corner.y, origin.y) };
        Bounds::from_corners(origin, corner)
    }

    pub fn union(&self, other: &Bounds<T>) -> Bounds<T> {
        let max = |a: T, b: T| if a > b { a } else { b };
        let min = |a: T, b: T| if a < b { a } else { b };
        let (a, b) = (self.bottom_right(), other.bottom_right());
        Bounds::from_corners(
            Point { x: min(self.origin.x, other.origin.x), y: min(self.origin.y, other.origin.y) },
            Point { x: max(a.x, b.x), y: max(a.y, b.y) },
        )
    }

    pub fn contains(&self, point: &Point<T>) -> bool {
        let corner = self.bottom_right();
        point.x >= self.origin.x && point.x < corner.x && point.y >= self.origin.y && point.y < corner.y
    }

    pub fn is_empty(&self) -> bool {
        !(self.size.width > T::default()) || !(self.size.height > T::default())
    }
}

impl<T: Half + Add<Output = T> + Copy> Bounds<T> {
    pub fn half_perimeter(&self) -> T {
        self.size.width + self.size.height
    }
}

impl Bounds<DevicePixels> {
    pub fn is_zero(&self) -> bool {
        self.size.width.0 == 0 || self.size.height.0 == 0
    }
}

impl Bounds<Pixels> {
    pub fn scale(&self, factor: f32) -> Bounds<ScaledPixels> {
        Bounds { origin: self.origin.scale(factor), size: self.size.scale(factor) }
    }
}

/// How many radii from its corner a continuous corner's curve leaves each edge, Apple's, as the shaders draw one
/// (`CONTINUOUS_CORNER_REACH` in shaders.wgsl, which build.rs checks is this).
pub const CONTINUOUS_CORNER_REACH: f32 = 1.528665;

/// How far from its corner a box's continuous corner of `radius` bends, where its shorter side is `shorter`: 1.528665
/// radii, or as much as fits and at least the radius, as `continuous_corner` in shaders.wgsl draws it. Past it, the
/// box's edge is straight. What it covers for certain is still all that's a radius in from its edges: the curve's
/// middle is a circle's, a third of a radius in from the corner, so the curve never reaches that far in. A box's
/// background and its clip (`mask_coverage`) both have this corner.
pub fn corner_reach(radius: f32, shorter: f32) -> f32 {
    if radius <= 0.0 {
        return 0.0;
    }
    radius.max((CONTINUOUS_CORNER_REACH * radius).min(shorter / 2.0))
}

#[derive(Clone, Copy, Default, Debug, PartialEq)]
#[repr(C)]
pub struct Corners<T> {
    pub top_left: T,
    pub top_right: T,
    pub bottom_right: T,
    pub bottom_left: T,
}

impl<T: Clone> Corners<T> {
    pub fn all(value: T) -> Corners<T> {
        Corners { top_left: value.clone(), top_right: value.clone(), bottom_right: value.clone(), bottom_left: value }
    }
}
impl Corners<Pixels> {
    pub fn scale(&self, factor: f32) -> Corners<ScaledPixels> {
        Corners {
            top_left: self.top_left.scale(factor),
            top_right: self.top_right.scale(factor),
            bottom_right: self.bottom_right.scale(factor),
            bottom_left: self.bottom_left.scale(factor),
        }
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq)]
#[repr(C)]
pub struct Edges<T> {
    pub top: T,
    pub right: T,
    pub bottom: T,
    pub left: T,
}
impl Edges<Pixels> {
    pub fn scale(&self, factor: f32) -> Edges<ScaledPixels> {
        Edges { top: self.top.scale(factor), right: self.right.scale(factor), bottom: self.bottom.scale(factor), left: self.left.scale(factor) }
    }
}

/// What a primitive is clipped to: a box, its corners rounded by `corner_radii`, as `overflow: hidden` clips what's in
/// a rounded box to its rounded inside.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
#[repr(C)]
pub struct ContentMask<T> {
    pub bounds: Bounds<T>,
    pub corner_radii: Corners<T>,
}

impl<T: Default> From<Bounds<T>> for ContentMask<T> {
    fn from(bounds: Bounds<T>) -> Self {
        ContentMask { bounds, corner_radii: Corners::default() }
    }
}

impl ContentMask<f32> {
    /// What both clip to, as one mask: their boxes' overlap, each of its corners rounded as whichever of them cuts it
    /// most. Where their corners meet, as a rounded box's and what scrolls in it do, that's exact; where one's corner
    /// is only a little inside the other's rounding, it's rounded as little as keeps it inside the other's arc; and
    /// where it's outside the other's arc, with no rounding of its own that keeps it in (a small box's whose side is
    /// along a rounded edge's, as a pill's avatar passing a pane's corner), its side is pulled in to the arc, which
    /// cuts a sliver more than the two do.
    pub fn intersect(&self, other: &ContentMask<f32>) -> ContentMask<f32> {
        // One the other doesn't cut at all (its box holds it and its rounding is clear of its corners) is what both clip
        // to as it is, its own rounding kept: what's drawn in a window's whole box, or a layer's, isn't cut otherwise.
        for (inner, outer) in [(self, other), (other, self)] {
            let (start, end, outer_end) = (inner.bounds.origin, inner.bounds.bottom_right(), outer.bounds.bottom_right());
            if start.x >= outer.bounds.origin.x && start.y >= outer.bounds.origin.y && end.x <= outer_end.x && end.y <= outer_end.y && (0..4).all(|at| outer.cut(&inner.bounds, at) == Some(0.0)) {
                return *inner;
            }
        }
        let mut bounds = self.bounds.intersect(&other.bounds);
        for _ in 0..4 {
            let before = bounds;
            for mask in [self, other] {
                for at in 0..4 {
                    if mask.cut(&bounds, at).is_none() {
                        bounds = mask.pulled(&bounds, at);
                    }
                }
            }
            if bounds == before {
                break;
            }
        }
        let corner = |at: usize| self.cut(&bounds, at).unwrap_or(0.0).max(other.cut(&bounds, at).unwrap_or(0.0));
        ContentMask { bounds, corner_radii: Corners { top_left: corner(0), top_right: corner(1), bottom_right: corner(2), bottom_left: corner(3) } }
    }

    /// Where corner `at` (the top left first, clockwise) of `inside`, a box inside this mask, is in from this mask's
    /// corner, across and down as if both were top left, and the radius of this mask's rounding there.
    fn reach(&self, inside: &Bounds<f32>, at: usize) -> (f32, f32, f32) {
        let radii = &self.corner_radii;
        let radius = [radii.top_left, radii.top_right, radii.bottom_right, radii.bottom_left][at];
        let (mask, inside_end) = (self.bounds.bottom_right(), inside.bottom_right());
        let across = if at == 1 || at == 2 { mask.x - inside_end.x } else { inside.origin.x - self.bounds.origin.x }.max(0.0);
        let down = if at >= 2 { mask.y - inside_end.y } else { inside.origin.y - self.bounds.origin.y }.max(0.0);
        (across, down, radius)
    }

    /// Whether a corner `in` from this mask's corner, across `x` and down `y`, is inside its rounding's arc, a circle's.
    /// The mask is clipped with a continuous corner (`corner_reach`), which is inside that circle, so a box kept inside
    /// the circle reaches at most 2.3% of the radius past the mask; one radius per corner of the box can't follow the
    /// mask's own curve where their corners don't meet.
    fn kept(radius: f32, x: f32, y: f32) -> bool {
        x >= radius || y >= radius || (radius - x).hypot(radius - y) <= radius + 0.01
    }

    /// How round corner `at` of `inside`, a box inside this mask, must be to keep it inside this mask's rounding
    /// there; none if even its roundest isn't enough.
    fn cut(&self, inside: &Bounds<f32>, at: usize) -> Option<f32> {
        let (across, down, radius) = self.reach(inside, at);
        if radius <= 0.0 {
            return Some(0.0);
        }
        let kept = |x: f32, y: f32| Self::kept(radius, x, y);
        // Its corner is clear of the rounding (past it along an edge, or inside its arc), and so is the rest of it.
        if kept(across, down) {
            return Some(0.0);
        }
        // Rounded `round`, its arc is inside this mask's: it's convex, as this mask is, so its arc's points tell.
        let keeps = |round: f32| {
            (0..=8).all(|step| {
                let angle = step as f32 * std::f32::consts::FRAC_PI_2 / 8.0;
                kept(across + round * (1.0 - angle.cos()), down + round * (1.0 - angle.sin()))
            })
        };
        let most = (inside.size.width.min(inside.size.height) / 2.0).max(0.0);
        if !keeps(most) {
            return None;
        }
        let (mut low, mut high) = (0.0, most);
        for _ in 0..12 {
            let middle = (low + high) / 2.0;
            if keeps(middle) {
                high = middle;
            } else {
                low = middle;
            }
        }
        Some(high)
    }

    /// `inside` with the side at its corner `at` that's nearer this mask's arc pulled in as little as lets some rounding
    /// of the corner keep it inside the arc (at most until the corner is on it), where none does.
    fn pulled(&self, inside: &Bounds<f32>, at: usize) -> Bounds<f32> {
        let (across, down, radius) = self.reach(inside, at);
        // How far in from the mask's side the arc is, at `from` in from the other: where a corner at that depth is on it.
        let arc = |from: f32| radius - (radius * radius - (radius - from) * (radius - from)).max(0.0).sqrt();
        let (sideways, upwards) = (arc(down) - across, arc(across) - down);
        let along = sideways <= upwards;
        let pulled = |by: f32| {
            let mut pulled = *inside;
            if along {
                pulled.size.width = (pulled.size.width - by).max(0.0);
                if at == 0 || at == 3 {
                    pulled.origin.x += by;
                }
            } else {
                pulled.size.height = (pulled.size.height - by).max(0.0);
                if at < 2 {
                    pulled.origin.y += by;
                }
            }
            pulled
        };
        let (mut low, mut high) = (0.0, if along { sideways } else { upwards });
        for _ in 0..12 {
            let middle = (low + high) / 2.0;
            if self.cut(&pulled(middle), at).is_some() {
                high = middle;
            } else {
                low = middle;
            }
        }
        pulled(high)
    }
}

impl ContentMask<ScaledPixels> {
    pub fn intersect(&self, other: &ContentMask<ScaledPixels>) -> ContentMask<ScaledPixels> {
        let raw = |mask: &ContentMask<ScaledPixels>| mask.map(|length| length.0);
        raw(self).intersect(&raw(other)).map(ScaledPixels)
    }

    /// Its box less its corners' rounding all round: what it surely leaves whole.
    pub fn inner(&self) -> Bounds<ScaledPixels> {
        let radii = &self.corner_radii;
        let inset = radii.top_left.0.max(radii.top_right.0).max(radii.bottom_right.0).max(radii.bottom_left.0);
        let Bounds { origin, size } = self.bounds;
        Bounds {
            origin: Point { x: ScaledPixels(origin.x.0 + inset), y: ScaledPixels(origin.y.0 + inset) },
            size: Size { width: ScaledPixels((size.width.0 - 2.0 * inset).max(0.0)), height: ScaledPixels((size.height.0 - 2.0 * inset).max(0.0)) },
        }
    }
}

impl<T: Copy> ContentMask<T> {
    pub fn map<U>(&self, f: impl Fn(T) -> U) -> ContentMask<U> {
        let radii = &self.corner_radii;
        ContentMask {
            bounds: Bounds { origin: self.bounds.origin.map(&f), size: self.bounds.size.map(&f) },
            corner_radii: Corners { top_left: f(radii.top_left), top_right: f(radii.top_right), bottom_right: f(radii.bottom_right), bottom_left: f(radii.bottom_left) },
        }
    }
}

/// A colour in sRGB, each channel 0 to 1.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Rgba {
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub a: f32,
}

/// A colour by hue, saturation and lightness, as the shaders take it.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
#[repr(C)]
pub struct Hsla {
    pub h: f32,
    pub s: f32,
    pub l: f32,
    pub a: f32,
}

impl Hsla {
    pub fn transparent_black() -> Hsla {
        Hsla::default()
    }
    pub fn opacity(&self, factor: f32) -> Hsla {
        Hsla { a: self.a * factor.clamp(0.0, 1.0), ..*self }
    }
    pub fn is_transparent(&self) -> bool {
        self.a == 0.0
    }
}

impl From<Rgba> for Hsla {
    fn from(color: Rgba) -> Hsla {
        let r = color.r;
        let g = color.g;
        let b = color.b;
        let max = r.max(g.max(b));
        let min = r.min(g.min(b));
        let delta = max - min;
        let l = (max + min) / 2.0;
        let s = if l == 0.0 || l == 1.0 {
            0.0
        } else if l < 0.5 {
            delta / (2.0 * l)
        } else {
            delta / (2.0 - 2.0 * l)
        };
        let h = if delta == 0.0 {
            0.0
        } else if max == r {
            ((g - b) / delta).rem_euclid(6.0) / 6.0
        } else if max == g {
            ((b - r) / delta + 2.0) / 6.0
        } else {
            ((r - g) / delta + 4.0) / 6.0
        };
        Hsla { h, s, l, a: color.a }
    }
}

impl From<Hsla> for Rgba {
    fn from(color: Hsla) -> Rgba {
        let h = color.h * 6.0;
        let s = color.s;
        let l = color.l;
        let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
        let x = c * (1.0 - ((h % 2.0) - 1.0).abs());
        let m = l - c / 2.0;
        let (r, g, b) = match h as u32 {
            0 => (c, x, 0.0),
            1 => (x, c, 0.0),
            2 => (0.0, c, x),
            3 => (0.0, x, c),
            4 => (x, 0.0, c),
            _ => (c, 0.0, x),
        };
        Rgba { r: r + m, g: g + m, b: b + m, a: color.a }
    }
}
