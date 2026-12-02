// Copied from Zed's GPUI (github.com/zed-industries/zed, crates/gpui/src/platform/blade/shaders.wgsl) at commit
// 69e2130295c2649963eb639fc70b4f2ee8ea1624 (gpui 0.2.2 on crates.io), without its paths and video surfaces, which the
// native host doesn't draw, and with backdrops, inset shadows and transformed quads, shadows and images, which are
// ours; its bindings numbered as GPUI's wgpu shaders number them (crates/gpui_wgpu/src/shaders.wgsl): the frame's in
// group 0, a blur's parameters in group 1, and the texture it samples in group 2; a batch's instances are its vertex
// data, as WebGL2 has no storage buffers (`Instance` in scene.rs). Copyright 2022 - 2025 Zed Industries, Inc.
// Licensed under the Apache License, Version 2.0 (clients/app/renderer/LICENSE-APACHE); this file is changed from the
// original.

/* Functions useful for debugging:

// A heat map color for debugging (blue -> cyan -> green -> yellow -> red).
fn heat_map_color(value: f32, minValue: f32, maxValue: f32, position: vec2<f32>) -> vec4<f32> {
    // Normalize value to 0-1 range
    let t = clamp((value - minValue) / (maxValue - minValue), 0.0, 1.0);

    // Heat map color calculation
    let r = t * t;
    let g = 4.0 * t * (1.0 - t);
    let b = (1.0 - t) * (1.0 - t);
    let heat_color = vec3<f32>(r, g, b);

    // Create a checkerboard pattern (black and white)
    let sum = floor(position.x / 3) + floor(position.y / 3);
    let is_odd = fract(sum * 0.5); // 0.0 for even, 0.5 for odd
    let checker_value = is_odd * 2.0; // 0.0 for even, 1.0 for odd
    let checker_color = vec3<f32>(checker_value);

    // Determine if value is in range (1.0 if in range, 0.0 if out of range)
    let in_range = step(minValue, value) * step(value, maxValue);

    // Mix checkerboard and heat map based on whether value is in range
    let final_color = mix(checker_color, heat_color, in_range);

    return vec4<f32>(final_color, 1.0);
}

*/

fn color_brightness(color: vec3<f32>) -> f32 {
    // REC. 601 luminance coefficients for perceived brightness
    return dot(color, vec3<f32>(0.30, 0.59, 0.11));
}

fn light_on_dark_contrast(enhancedContrast: f32, color: vec3<f32>) -> f32 {
    let brightness = color_brightness(color);
    let multiplier = saturate(4.0 * (0.75 - brightness));
    return enhancedContrast * multiplier;
}

fn enhance_contrast(alpha: f32, k: f32) -> f32 {
    return alpha * (k + 1.0) / (alpha * k + 1.0);
}

fn apply_alpha_correction(a: f32, b: f32, g: vec4<f32>) -> f32 {
    let brightness_adjustment = g.x * b + g.y;
    let correction = brightness_adjustment * a + (g.z * b + g.w);
    return a + a * (1.0 - a) * correction;
}

fn apply_contrast_and_gamma_correction(sample: f32, color: vec3<f32>, enhanced_contrast_factor: f32, gamma_ratios: vec4<f32>) -> f32 {
    let enhanced_contrast = light_on_dark_contrast(enhanced_contrast_factor, color);
    let brightness = color_brightness(color);

    let contrasted = enhance_contrast(sample, enhanced_contrast);
    return apply_alpha_correction(contrasted, brightness, gamma_ratios);
}

// The target's size, and where in the scene its top left is: a window's part draws its own box of the scene.
struct GlobalParams {
    viewport_size: vec2<f32>,
    origin: vec2<f32>,
}

struct GammaParams {
    gamma_ratios: vec4<f32>,
    grayscale_enhanced_contrast: f32,
    pad0: f32,
    pad1: f32,
    pad2: f32,
}

@group(0) @binding(0) var<uniform> globals: GlobalParams;
@group(0) @binding(1) var<uniform> gamma_params: GammaParams;
// A 64×64 tile of blue noise, which `dither` reads.
@group(0) @binding(2) var t_noise: texture_2d<f32>;
@group(2) @binding(0) var t_sprite: texture_2d<f32>;
@group(2) @binding(1) var s_sprite: sampler;

const M_PI_F: f32 = 3.1415926;
const GRAYSCALE_FACTORS: vec3<f32> = vec3<f32>(0.2126, 0.7152, 0.0722);

struct Bounds {
    origin: vec2<f32>,
    size: vec2<f32>,
}

struct Corners {
    top_left: f32,
    top_right: f32,
    bottom_right: f32,
    bottom_left: f32,
}

struct Edges {
    top: f32,
    right: f32,
    bottom: f32,
    left: f32,
}

struct TransformationMatrix {
    rotation_scale: mat2x2<f32>,
    translation: vec2<f32>,
}

// An instance's parts as its attributes hold them (`Instance` in scene.rs), as the functions here take them: a box
// is its origin then its size, its corners from the top left clockwise, its edges from the top clockwise, and a
// transformation its 2x2 matrix, stored row-major, then its translation.
fn bounds_of(bounds: vec4<f32>) -> Bounds {
    return Bounds(bounds.xy, bounds.zw);
}

fn corners_of(corners: vec4<f32>) -> Corners {
    return Corners(corners.x, corners.y, corners.z, corners.w);
}

fn edges_of(edges: vec4<f32>) -> Edges {
    return Edges(edges.x, edges.y, edges.z, edges.w);
}

fn transformation_of(rotation_scale: vec4<f32>, translation: vec2<f32>) -> TransformationMatrix {
    return TransformationMatrix(mat2x2<f32>(rotation_scale.xy, rotation_scale.zw), translation);
}

fn to_device_position_impl(position: vec2<f32>) -> vec4<f32> {
    let device_position = (position - globals.origin) / globals.viewport_size * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0);
    return vec4<f32>(device_position, 0.0, 1.0);
}

fn to_device_position(unit_vertex: vec2<f32>, bounds: Bounds) -> vec4<f32> {
    let position = unit_vertex * vec2<f32>(bounds.size) + bounds.origin;
    return to_device_position_impl(position);
}

fn to_device_position_transformed(unit_vertex: vec2<f32>, bounds: Bounds, transform: TransformationMatrix) -> vec4<f32> {
    let position = unit_vertex * vec2<f32>(bounds.size) + bounds.origin;
    //Note: Rust side stores it as row-major, so transposing here
    let transformed = transpose(transform.rotation_scale) * position + transform.translation;
    return to_device_position_impl(transformed);
}

// `bounds` and a device pixel round it, in its own space before `transform`: where a quad's antialiased edge is drawn
// (`fs_quad`), up to half a pixel outside it. Drawn only within its bounds, a pixel whose middle was a float's rounding
// outside an edge that isn't on whole pixels (a turned card's) wasn't drawn at all, and one a rounding inside it was
// drawn half, so its edges stepped and a scene moved by whole pixels wasn't drawn the same, 45 to 94 levels apart
// (generated seeds 2, 16 and 25).
fn outset(bounds: Bounds, transform: TransformationMatrix) -> Bounds {
    let scale = max(min(length(transform.rotation_scale[0]), length(transform.rotation_scale[1])), 1e-6);
    let pixel = vec2<f32>(1.0 / scale);
    return Bounds(bounds.origin - pixel, bounds.size + 2.0 * pixel);
}

// Where in the atlas `unit_vertex` of `tile` is, its box in the atlas's texels (origin, size).
fn to_tile_position(unit_vertex: vec2<f32>, tile: vec4<f32>) -> vec2<f32> {
  let atlas_size = vec2<f32>(textureDimensions(t_sprite, 0));
  return (tile.xy + unit_vertex * tile.zw) / atlas_size;
}

// `uv` (in its atlas texture, 0 to 1) kept to where a bilinear tap reads only the texels of the tile at `origin`, `size`
// texels across: no nearer its edge than the middle of its outermost texel, the clear pixel all round it (`Atlas`), so
// a sprite drawn between device pixels (turned, grown, moved by a fraction) never mixes in the tile packed beside it.
fn within_tile(uv: vec2<f32>, origin: vec2<f32>, size: vec2<f32>) -> vec2<f32> {
  let atlas_size = vec2<f32>(textureDimensions(t_sprite, 0));
  return clamp(uv * atlas_size, origin + 0.5, origin + size - 0.5) / atlas_size;
}

fn distance_from_clip_rect_impl(position: vec2<f32>, clip_bounds: Bounds) -> vec4<f32> {
    let tl = position - clip_bounds.origin;
    let br = clip_bounds.origin + clip_bounds.size - position;
    return vec4<f32>(tl.x, br.x, tl.y, br.y);
}

fn distance_from_clip_rect(unit_vertex: vec2<f32>, bounds: Bounds, clip_bounds: Bounds) -> vec4<f32> {
    let position = unit_vertex * vec2<f32>(bounds.size) + bounds.origin;
    return distance_from_clip_rect_impl(position, clip_bounds);
}

fn distance_from_clip_rect_transformed(unit_vertex: vec2<f32>, bounds: Bounds, clip_bounds: Bounds, transform: TransformationMatrix) -> vec4<f32> {
    let position = unit_vertex * vec2<f32>(bounds.size) + bounds.origin;
    let transformed = transpose(transform.rotation_scale) * position + transform.translation;
    return distance_from_clip_rect_impl(transformed, clip_bounds);
}

// How much of a pixel its mask leaves, from how far its middle is inside each of the mask's edges (left, right, top,
// bottom: `distance_from_clip_rect_impl`) and the mask's corners' `radii`: none outside its box, and in a rounded
// corner as much as is inside its curve, the continuous corner a quad's own is drawn with (`continuous_corner`),
// smoothed as that is, so what a rounded box clips is cut where its own background is. A circle of the radius
// reaches up to 2.3% of it past that curve, so a picture in a box rounded 80 pt showed 1.8 pt past the box's corner.
fn mask_coverage(distances: vec4<f32>, radii: vec4<f32>) -> f32 {
    if (any(distances < vec4<f32>(0.0))) {
        return 0.0;
    }
    let left = distances.x < distances.y;
    let radius = select(select(radii.z, radii.w, left), select(radii.y, radii.x, left), distances.z < distances.w);
    let half_size = vec2<f32>(distances.x + distances.y, distances.z + distances.w) / 2.0;
    let from_centre = vec2<f32>(corner_reach(radius, half_size)) - vec2<f32>(min(distances.x, distances.y), min(distances.z, distances.w));
    // Clear of the corner's curve, which is most of what's clipped, before its exponent is worked out.
    if (any(from_centre <= vec2<f32>(0.0))) {
        return 1.0;
    }
    return saturate(0.5 - quad_sdf_impl(from_centre, continuous_corner(radius, half_size)));
}

// `color`, premultiplied as `blend_color` gives it, with only `coverage` of it drawn.
fn masked(color: vec4<f32>, coverage: f32) -> vec4<f32> {
    return color * coverage;
}

/// Hsla to linear RGBA conversion.
fn hsla_to_rgba(hsla: vec4<f32>) -> vec4<f32> {
    let h = hsla.x * 6.0; // Now, it's an angle but scaled in [0, 6) range
    let s = hsla.y;
    let l = hsla.z;
    let a = hsla.w;

    let c = (1.0 - abs(2.0 * l - 1.0)) * s;
    let x = c * (1.0 - abs(h % 2.0 - 1.0));
    let m = l - c / 2.0;
    var color = vec3<f32>(m);

    if (h >= 0.0 && h < 1.0) {
        color.r += c;
        color.g += x;
    } else if (h >= 1.0 && h < 2.0) {
        color.r += x;
        color.g += c;
    } else if (h >= 2.0 && h < 3.0) {
        color.g += c;
        color.b += x;
    } else if (h >= 3.0 && h < 4.0) {
        color.g += x;
        color.b += c;
    } else if (h >= 4.0 && h < 5.0) {
        color.r += x;
        color.b += c;
    } else {
        color.r += c;
        color.b += x;
    }

    return vec4<f32>(color, a);
}

fn over(below: vec4<f32>, above: vec4<f32>) -> vec4<f32> {
    let alpha = above.a + below.a * (1.0 - above.a);
    let color = (above.rgb * above.a + below.rgb * below.a * (1.0 - above.a)) / alpha;
    return vec4<f32>(color, alpha);
}

// A standard gaussian function, used for weighting samples
fn gaussian(x: f32, sigma: f32) -> f32{
    return exp(-(x * x) / (2.0 * sigma * sigma)) / (sqrt(2.0 * M_PI_F) * sigma);
}

// This approximates the error function, needed for the gaussian integral
fn erf(v: vec2<f32>) -> vec2<f32> {
    let s = sign(v);
    let a = abs(v);
    let r1 = 1.0 + (0.278393 + (0.230389 + (0.000972 + 0.078108 * a) * a) * a) * a;
    let r2 = r1 * r1;
    return s - s / (r2 * r2);
}

fn blur_along_x(x: f32, y: f32, sigma: f32, corner: f32, half_size: vec2<f32>) -> f32 {
  let delta = min(half_size.y - corner - abs(y), 0.0);
  let curved = half_size.x - corner + sqrt(max(0.0, corner * corner - delta * delta));
  let integral = 0.5 + 0.5 * erf((x + vec2<f32>(-curved, curved)) * (sqrt(0.5) / sigma));
  return integral.y - integral.x;
}

// Selects corner radius based on quadrant.
fn pick_corner_radius(center_to_point: vec2<f32>, radii: Corners) -> f32 {
    if (center_to_point.x < 0.0) {
        if (center_to_point.y < 0.0) {
            return radii.top_left;
        } else {
            return radii.bottom_left;
        }
    } else {
        if (center_to_point.y < 0.0) {
            return radii.top_right;
        } else {
            return radii.bottom_right;
        }
    }
}

// A corner of `radius` as Apple draws one, continuous (SwiftUI's `RoundedRectangle(style: .continuous)`, a layer's
// `cornerCurve`): its curve leaves each edge 1.528 radii from the corner, where a circle's leaves at one, and bends
// from straight, its curvature growing from nothing (G2), where a circle's jumps from none to all of it. Here it's a
// superellipse across that reach, whose exponent puts its middle where the circle's is, so a corner looks as round as
// its radius says. Where a box has no room for the whole reach, as a capsule hasn't, it's as much as fits, and a
// circle at the radius. `x` is its reach, `y` its exponent (2, a circle's, where there's no room to spare).
fn continuous_corner(radius: f32, half_size: vec2<f32>) -> vec2<f32> {
    if (radius <= 0.0) {
        return vec2<f32>(0.0, 2.0);
    }
    let reach = corner_reach(radius, half_size);
    // A circle's middle is radius·(1 - 1/√2) in from each edge; a superellipse's, reach·(1 - 2^(-1/exponent)).
    let exponent = -log(2.0) / log(1.0 - (1.0 - inverseSqrt(2.0)) * radius / reach);
    return vec2<f32>(reach, exponent);
}

// How many radii from its corner a continuous corner's curve leaves each edge. Rust's `geometry::corner_reach` works out
// what a box covers by it, and build.rs builds nothing while the two constants differ.
const CONTINUOUS_CORNER_REACH: f32 = 1.528665;

// How far in from its corner a continuous corner of `radius` bends (`continuous_corner`'s reach), without its exponent.
fn corner_reach(radius: f32, half_size: vec2<f32>) -> f32 {
    return max(radius, min(CONTINUOUS_CORNER_REACH * radius, min(half_size.x, half_size.y)));
}

// Signed distance of the point to the quad's border - positive outside the
// border, and negative inside.
//
// See comments on similar code using `quad_sdf_impl` in `fs_quad` for
// explanation.
fn quad_sdf(point: vec2<f32>, bounds: Bounds, corner_radii: Corners) -> f32 {
    let half_size = bounds.size / 2.0;
    let center = bounds.origin + half_size;
    let center_to_point = point - center;
    let corner = continuous_corner(pick_corner_radius(center_to_point, corner_radii), half_size);
    let corner_to_point = abs(center_to_point) - half_size;
    let corner_center_to_point = corner_to_point + corner.x;
    return quad_sdf_impl(corner_center_to_point, corner);
}

// `corner` is `continuous_corner`'s: its reach and its exponent.
fn quad_sdf_impl(corner_center_to_point: vec2<f32>, corner: vec2<f32>) -> f32 {
    let corner_radius = corner.x;
    if (corner_radius == 0.0) {
        // Fast path for unrounded corners.
        return max(corner_center_to_point.x, corner_center_to_point.y);
    } else if (corner_center_to_point.x > 0.0 && corner_center_to_point.y > 0.0) {
        // In the corner: how far it is from its superellipse, |p|ₙ = reach, to first order (the norm's excess over
        // its gradient's length), in terms of its larger side so that nothing overflows.
        let n = corner.y;
        let most = max(corner_center_to_point.x, corner_center_to_point.y);
        let unit = corner_center_to_point / most;
        let norm = pow(pow(unit.x, n) + pow(unit.y, n), 1.0 / n);
        let gradient = pow(unit / norm, vec2<f32>(n - 1.0));
        return (most * norm - corner_radius) / length(gradient);
    } else {
        // Signed distance of the point from a quad that is inset by corner_radius.
        // It is negative inside this quad, and positive outside.
        let signed_distance_to_inset_quad =
            // 0 inside the inset quad, and positive outside.
            length(max(vec2<f32>(0.0), corner_center_to_point)) +
            // 0 outside the inset quad, and negative inside.
            min(0.0, max(corner_center_to_point.x, corner_center_to_point.y));

        return signed_distance_to_inset_quad - corner_radius;
    }
}

// A straight colour, `alpha_factor` of it drawn, as every fragment gives it and every target, texture and atlas tile
// holds it: premultiplied by its alpha, which every pipeline blends (`Layouts::new`).
fn blend_color(color: vec4<f32>, alpha_factor: f32) -> vec4<f32> {
    let alpha = color.a * alpha_factor;
    return vec4<f32>(color.rgb * alpha, alpha);
}

// How far to move a colour at pixel `position` so that what changes slowly across pixels, as a gradient, a shadow's
// edge or a blur does, shows no bands where its 8 bits a channel step: less than half a step either way, by blue
// noise, whose dither the eye doesn't see as a pattern, as Skia dithers a gradient. The noise is laid from the pixel
// nearest the top left of what's drawn (`anchor`, in the scene), not the frame's, so it moves with it: a tile drawn once
// and moved (a scroll's) has them as they'd be drawn where it's moved to. A top left on a half pixel, as a layout's often
// is, is taken as the pixel after it a little short of the half: at the half itself, the same box moved by whole pixels
// came a float's rounding either side and shifted its whole dither (generated seed 7, frame 26: 66,132 pixels a level
// apart).
fn dither(position: vec2<f32>, anchor: vec2<f32>) -> f32 {
    let at = vec2<i32>(floor(position)) - vec2<i32>(floor(anchor - globals.origin + 0.5 + 1.0 / 64.0));
    return (textureLoad(t_noise, vec2<u32>(at & vec2<i32>(63)), 0).r - 0.5) / 255.0;
}

// `blend_color`, dithered at `position` from `anchor` (`dither`): its colour, and its alpha where it's see-through,
// which is all of a shadow's change.
fn blend_color_dithered(color: vec4<f32>, alpha_factor: f32, position: vec2<f32>, anchor: vec2<f32>) -> vec4<f32> {
    let noise = dither(position, anchor);
    let alpha = color.a * alpha_factor;
    let dithered = select(alpha, saturate(alpha + noise), alpha > 0.0 && alpha < 1.0);
    return blend_color(vec4<f32>(color.rgb + noise, 1.0), dithered);
}

// --- quads --- //

// A quad, as its instance's vertex data holds it (`Instance` in scene.rs).
struct Quad {
    @location(0) border_style: u32,
    @location(1) bounds: vec4<f32>,
    @location(2) mask_bounds: vec4<f32>,
    @location(3) mask_radii: vec4<f32>,
    @location(4) background: vec4<f32>,
    @location(5) border_color: vec4<f32>,
    @location(6) corner_radii: vec4<f32>,
    @location(7) border_widths: vec4<f32>,
    @location(8) rotation_scale: vec4<f32>,
    @location(9) translation: vec2<f32>,
}

struct QuadVarying {
    @builtin(position) position: vec4<f32>,
    @location(0) @interpolate(flat) border_color: vec4<f32>,
    @location(1) @interpolate(flat) border_style: u32,
    // TODO: use `clip_distance` once Naga supports it
    @location(2) clip_distances: vec4<f32>,
    @location(3) @interpolate(flat) background: vec4<f32>,
    @location(4) @interpolate(flat) bounds: vec4<f32>,
    @location(5) @interpolate(flat) corner_radii: vec4<f32>,
    // Where it is in the quad's own space, before its transformation, which its edges are measured in.
    @location(6) local: vec2<f32>,
    @location(7) @interpolate(flat) mask_radii: vec4<f32>,
    @location(8) @interpolate(flat) border_widths: vec4<f32>,
}

@vertex
fn vs_quad(@builtin(vertex_index) vertex_id: u32, quad: Quad) -> QuadVarying {
    let unit_vertex = vec2<f32>(f32(vertex_id & 1u), 0.5 * f32(vertex_id & 2u));
    let transformation = transformation_of(quad.rotation_scale, quad.translation);

    var out = QuadVarying();
    let drawn = outset(bounds_of(quad.bounds), transformation);
    out.position = to_device_position_transformed(unit_vertex, drawn, transformation);
    out.local = unit_vertex * vec2<f32>(drawn.size) + drawn.origin;
    out.background = hsla_to_rgba(quad.background);
    out.border_color = hsla_to_rgba(quad.border_color);
    out.border_style = quad.border_style;
    out.bounds = quad.bounds;
    out.corner_radii = quad.corner_radii;
    out.border_widths = quad.border_widths;
    out.clip_distances = distance_from_clip_rect_transformed(unit_vertex, drawn, bounds_of(quad.mask_bounds), transformation);
    out.mask_radii = quad.mask_radii;
    return out;
}

@fragment
fn fs_quad(input: QuadVarying) -> @location(0) vec4<f32> {
    // Alpha clip first, since we don't have `clip_distance`.
    let mask = mask_coverage(input.clip_distances, input.mask_radii);
    if (mask <= 0.0) {
        return vec4<f32>(0.0);
    }

    let bounds = bounds_of(input.bounds);
    let corner_radii = corners_of(input.corner_radii);
    let border_widths = edges_of(input.border_widths);
    let background_color = input.background;

    let unrounded = corner_radii.top_left == 0.0 &&
        corner_radii.bottom_left == 0.0 &&
        corner_radii.top_right == 0.0 &&
        corner_radii.bottom_right == 0.0;

    // Fast path when the quad is not rounded and doesn't have any border: as much as is inside its edges, all of a
    // pixel whose middle is half a pixel in, none of one half a pixel out (`outset`).
    if (border_widths.top == 0.0 &&
            border_widths.left == 0.0 &&
            border_widths.right == 0.0 &&
            border_widths.bottom == 0.0 &&
            unrounded) {
        let outside = abs(input.local - bounds.origin - bounds.size / 2.0) - bounds.size / 2.0;
        return masked(blend_color(background_color, saturate(0.5 - max(outside.x, outside.y))), mask);
    }

    let size = bounds.size;
    let half_size = size / 2.0;
    let point = input.local - bounds.origin;
    let center_to_point = point - half_size;

    // Signed distance field threshold for inclusion of pixels. 0.5 is the
    // minimum distance between the center of the pixel and the edge.
    let antialias_threshold = 0.5;

    // Width of the nearest borders
    let border = vec2<f32>(
        select(
            border_widths.right,
            border_widths.left,
            center_to_point.x < 0.0),
        select(
            border_widths.bottom,
            border_widths.top,
            center_to_point.y < 0.0));

    // 0-width borders are reduced so that `inner_sdf >= antialias_threshold`.
    // The purpose of this is to not draw antialiasing pixels in this case.
    let reduced_border =
        vec2<f32>(select(border.x, -antialias_threshold, border.x == 0.0),
                  select(border.y, -antialias_threshold, border.y == 0.0));

    // Vector from the corner of the quad bounds to the point, after mirroring
    // the point into the bottom right quadrant. Both components are <= 0.
    let corner_to_point = abs(center_to_point) - half_size;

    // Vector from straight border inner corner to point.
    let straight_border_inner_corner_to_point = corner_to_point + reduced_border;

    // Whether the point is far enough inside the quad, such that the pixels are
    // not affected by the straight border.
    let is_within_inner_straight_border =
        straight_border_inner_corner_to_point.x < -antialias_threshold &&
        straight_border_inner_corner_to_point.y < -antialias_threshold;

    // Fast path for points that must be part of the background: inside the border, half a pixel in from the edge (as
    // its antialiasing reaches), and not where the nearest corner bends (its reach), which is most of a card's, a
    // sheet's or a pane's pixels. It's taken before the corner's exponent (two logs and an inverse square root), which
    // only a pixel near a corner needs. Taken for any pixel inside a box with no border, one whose middle was a float's
    // rounding inside its edge was drawn whole and one a rounding outside it half, so a turned box's edge through
    // pixels' middles was drawn half here and whole there, as far as 104 levels apart moved by whole pixels
    // (generated seeds 16 and 25).
    let radius = pick_corner_radius(center_to_point, corner_radii);
    let reach = corner_reach(radius, half_size);
    if (is_within_inner_straight_border && all(corner_to_point < vec2<f32>(-antialias_threshold)) && (corner_to_point.x + reach < 0.0 || corner_to_point.y + reach < 0.0)) {
        return masked(blend_color(background_color, 1.0), mask);
    }

    // The nearest corner, continuous: how far in from the corner it bends (`corner_radius`), and how.
    let corner = continuous_corner(radius, half_size);
    let corner_radius = corner.x;

    // Vector from the point to the center of the rounded corner's circle, also
    // mirrored into bottom right quadrant.
    let corner_center_to_point = corner_to_point + corner_radius;

    // Whether the nearest point on the border is rounded
    let is_near_rounded_corner =
            corner_center_to_point.x >= 0 &&
            corner_center_to_point.y >= 0;

    // Whether the point is beyond the inner edge of the straight border.
    let is_beyond_inner_straight_border =
            straight_border_inner_corner_to_point.x > 0 ||
            straight_border_inner_corner_to_point.y > 0;

    // Signed distance of the point to the outside edge of the quad's border. It
    // is positive outside this edge, and negative inside.
    let outer_sdf = quad_sdf_impl(corner_center_to_point, corner);

    // Approximate signed distance of the point to the inside edge of the quad's
    // border. It is negative outside this edge (within the border), and
    // positive inside.
    //
    // This is not always an accurate signed distance:
    // * The rounded portions with varying border width use an approximation of
    //   nearest-point-on-ellipse.
    // * Where it's past the straight border's inner edge, near a corner, it's as far in as that edge: the corner's
    //   inner edge is no nearer, and meets it where the corner starts. A fixed -1.0 there drew a pixel where a corner
    //   meets its edge as all border or as half, as float noise put it either side, 36 levels apart, so a page moved
    //   by whole pixels wasn't drawn the same ("Connect your AI"'s Cancel, 23 Nov).
    var inner_sdf = 0.0;
    if (corner_center_to_point.x <= 0 || corner_center_to_point.y <= 0) {
        // Fast paths for straight borders.
        inner_sdf = -max(straight_border_inner_corner_to_point.x,
                         straight_border_inner_corner_to_point.y);
    } else if (is_beyond_inner_straight_border) {
        inner_sdf = -max(straight_border_inner_corner_to_point.x, straight_border_inner_corner_to_point.y);
    } else if (reduced_border.x == reduced_border.y) {
        // Fast path for circular inner edge.
        inner_sdf = -(outer_sdf + reduced_border.x);
    } else {
        let ellipse_radii = max(vec2<f32>(0.0), corner_radius - reduced_border);
        inner_sdf = quarter_ellipse_sdf(corner_center_to_point, ellipse_radii);
    }

    // Negative when inside the border
    let border_sdf = max(inner_sdf, outer_sdf);

    var color = background_color;
    if (border_sdf < antialias_threshold) {
        var border_color = input.border_color;

        // Dashed border logic when border_style == 1
        if (input.border_style == 1) {
            // Position along the perimeter in "dash space", where each dash
            // period has length 1
            var t = 0.0;

            // Total number of dash periods, so that the dash spacing can be
            // adjusted to evenly divide it
            var max_t = 0.0;

            // Border width is proportional to dash size. This is the behavior
            // used by browsers, but also avoids dashes from different segments
            // overlapping when dash size is smaller than the border width.
            //
            // Dash pattern: (2 * border width) dash, (1 * border width) gap
            let dash_length_per_width = 2.0;
            let dash_gap_per_width = 1.0;
            let dash_period_per_width = dash_length_per_width + dash_gap_per_width;

            // Since the dash size is determined by border width, the density of
            // dashes varies. Multiplying a pixel distance by this returns a
            // position in dash space - it has units (dash period / pixels). So
            // a dash velocity of (1 / 10) is 1 dash every 10 pixels.
            var dash_velocity = 0.0;

            // Dividing this by the border width gives the dash velocity
            let dv_numerator = 1.0 / dash_period_per_width;

            if (unrounded) {
                // When corners aren't rounded, the dashes are separately laid
                // out on each straight line, rather than around the whole
                // perimeter. This way each line starts and ends with a dash.
                let is_horizontal =
                        corner_center_to_point.x <
                        corner_center_to_point.y;

                // When applying dashed borders to just some, not all, the sides.
                // The way we chose border widths above sometimes comes with a 0 width value.
                // So we choose again to avoid division by zero.
                // TODO: A better solution exists taking a look at the whole file.
                // this does not fix single dashed borders at the corners
                let dashed_border = vec2<f32>(
                        max(
                            border_widths.bottom,
                            border_widths.top,
                        ),
                        max(
                            border_widths.right,
                            border_widths.left,
                        )
                   );

                let border_width = select(dashed_border.y, dashed_border.x, is_horizontal);
                dash_velocity = dv_numerator / border_width;
                t = select(point.y, point.x, is_horizontal) * dash_velocity;
                max_t = select(size.y, size.x, is_horizontal) * dash_velocity;
            } else {
                // When corners are rounded, the dashes are laid out clockwise
                // around the whole perimeter.

                let r_tr = continuous_corner(corner_radii.top_right, half_size).x;
                let r_br = continuous_corner(corner_radii.bottom_right, half_size).x;
                let r_bl = continuous_corner(corner_radii.bottom_left, half_size).x;
                let r_tl = continuous_corner(corner_radii.top_left, half_size).x;

                let w_t = border_widths.top;
                let w_r = border_widths.right;
                let w_b = border_widths.bottom;
                let w_l = border_widths.left;

                // Straight side dash velocities
                let dv_t = select(dv_numerator / w_t, 0.0, w_t <= 0.0);
                let dv_r = select(dv_numerator / w_r, 0.0, w_r <= 0.0);
                let dv_b = select(dv_numerator / w_b, 0.0, w_b <= 0.0);
                let dv_l = select(dv_numerator / w_l, 0.0, w_l <= 0.0);

                // Straight side lengths in dash space
                let s_t = (size.x - r_tl - r_tr) * dv_t;
                let s_r = (size.y - r_tr - r_br) * dv_r;
                let s_b = (size.x - r_br - r_bl) * dv_b;
                let s_l = (size.y - r_bl - r_tl) * dv_l;

                let corner_dash_velocity_tr = corner_dash_velocity(dv_t, dv_r);
                let corner_dash_velocity_br = corner_dash_velocity(dv_b, dv_r);
                let corner_dash_velocity_bl = corner_dash_velocity(dv_b, dv_l);
                let corner_dash_velocity_tl = corner_dash_velocity(dv_t, dv_l);

                // Corner lengths in dash space
                let c_tr = r_tr * (M_PI_F / 2.0) * corner_dash_velocity_tr;
                let c_br = r_br * (M_PI_F / 2.0) * corner_dash_velocity_br;
                let c_bl = r_bl * (M_PI_F / 2.0) * corner_dash_velocity_bl;
                let c_tl = r_tl * (M_PI_F / 2.0) * corner_dash_velocity_tl;

                // Cumulative dash space upto each segment
                let upto_tr = s_t;
                let upto_r = upto_tr + c_tr;
                let upto_br = upto_r + s_r;
                let upto_b = upto_br + c_br;
                let upto_bl = upto_b + s_b;
                let upto_l = upto_bl + c_bl;
                let upto_tl = upto_l + s_l;
                max_t = upto_tl + c_tl;

                if (is_near_rounded_corner) {
                    let radians = atan2(corner_center_to_point.y,
                                        corner_center_to_point.x);
                    let corner_t = radians * corner_radius;

                    if (center_to_point.x >= 0.0) {
                        if (center_to_point.y < 0.0) {
                            dash_velocity = corner_dash_velocity_tr;
                            // Subtracted because radians is pi/2 to 0 when
                            // going clockwise around the top right corner,
                            // since the y axis has been flipped
                            t = upto_r - corner_t * dash_velocity;
                        } else {
                            dash_velocity = corner_dash_velocity_br;
                            // Added because radians is 0 to pi/2 when going
                            // clockwise around the bottom-right corner
                            t = upto_br + corner_t * dash_velocity;
                        }
                    } else {
                        if (center_to_point.y >= 0.0) {
                            dash_velocity = corner_dash_velocity_bl;
                            // Subtracted because radians is pi/2 to 0 when
                            // going clockwise around the bottom-left corner,
                            // since the x axis has been flipped
                            t = upto_l - corner_t * dash_velocity;
                        } else {
                            dash_velocity = corner_dash_velocity_tl;
                            // Added because radians is 0 to pi/2 when going
                            // clockwise around the top-left corner, since both
                            // axis were flipped
                            t = upto_tl + corner_t * dash_velocity;
                        }
                    }
                } else {
                    // Straight borders
                    let is_horizontal =
                            corner_center_to_point.x <
                            corner_center_to_point.y;
                    if (is_horizontal) {
                        if (center_to_point.y < 0.0) {
                            dash_velocity = dv_t;
                            t = (point.x - r_tl) * dash_velocity;
                        } else {
                            dash_velocity = dv_b;
                            t = upto_bl - (point.x - r_bl) * dash_velocity;
                        }
                    } else {
                        if (center_to_point.x < 0.0) {
                            dash_velocity = dv_l;
                            t = upto_tl - (point.y - r_tl) * dash_velocity;
                        } else {
                            dash_velocity = dv_r;
                            t = upto_r + (point.y - r_tr) * dash_velocity;
                        }
                    }
                }
            }

            let dash_length = dash_length_per_width / dash_period_per_width;
            let desired_dash_gap = dash_gap_per_width / dash_period_per_width;

            // Straight borders should start and end with a dash, so max_t is
            // reduced to cause this.
            max_t -= select(0.0, dash_length, unrounded);
            if (max_t >= 1.0) {
                // Adjust dash gap to evenly divide max_t.
                let dash_count = floor(max_t);
                let dash_period = max_t / dash_count;
                border_color.a *= dash_alpha(
                    t,
                    dash_period,
                    dash_length,
                    dash_velocity,
                    antialias_threshold);
            } else if (unrounded) {
                // When there isn't enough space for the full gap between the
                // two start / end dashes of a straight border, reduce gap to
                // make them fit.
                let dash_gap = max_t - dash_length;
                if (dash_gap > 0.0) {
                    let dash_period = dash_length + dash_gap;
                    border_color.a *= dash_alpha(
                        t,
                        dash_period,
                        dash_length,
                        dash_velocity,
                        antialias_threshold);
                }
            }
        }

        // Blend the border on top of the background and then linearly interpolate
        // between the two as we slide inside the background.
        let blended_border = over(background_color, border_color);
        color = mix(background_color, blended_border,
                    saturate(antialias_threshold - inner_sdf));
    }

    return masked(blend_color(color, saturate(antialias_threshold - outer_sdf)), mask);
}

// Returns the dash velocity of a corner given the dash velocity of the two
// sides, by returning the slower velocity (larger dashes).
//
// Since 0 is used for dash velocity when the border width is 0 (instead of
// +inf), this returns the other dash velocity in that case.
//
// An alternative to this might be to appropriately interpolate the dash
// velocity around the corner, but that seems overcomplicated.
fn corner_dash_velocity(dv1: f32, dv2: f32) -> f32 {
    if (dv1 == 0.0) {
        return dv2;
    } else if (dv2 == 0.0) {
        return dv1;
    } else {
        return min(dv1, dv2);
    }
}

// Returns alpha used to render antialiased dashes.
// `t` is within the dash when `fmod(t, period) < length`.
fn dash_alpha(t: f32, period: f32, length: f32, dash_velocity: f32, antialias_threshold: f32) -> f32 {
    let half_period = period / 2;
    let half_length = length / 2;
    // Value in [-half_period, half_period].
    // The dash is in [-half_length, half_length].
    let centered = fmod(t + half_period - half_length, period) - half_period;
    // Signed distance for the dash, negative values are inside the dash.
    let signed_distance = abs(centered) - half_length;
    // Antialiased alpha based on the signed distance.
    return saturate(antialias_threshold - signed_distance / dash_velocity);
}

// This approximates distance to the nearest point to a quarter ellipse in a way
// that is sufficient for anti-aliasing when the ellipse is not very eccentric.
// The components of `point` are expected to be positive.
//
// Negative on the outside and positive on the inside.
fn quarter_ellipse_sdf(point: vec2<f32>, radii: vec2<f32>) -> f32 {
    // Scale the space to treat the ellipse like a unit circle.
    let circle_vec = point / radii;
    let unit_circle_sdf = length(circle_vec) - 1.0;
    // Approximate up-scaling of the length by using the average of the radii.
    //
    // TODO: A better solution would be to use the gradient of the implicit
    // function for an ellipse to approximate a scaling factor.
    return unit_circle_sdf * (radii.x + radii.y) * -0.5;
}

// Modulus that has the same sign as `a`.
fn fmod(a: f32, b: f32) -> f32 {
    return a - b * trunc(a / b);
}

// --- shadows --- //

// A shadow, as its instance's vertex data holds it (`Instance` in scene.rs). Ours: an inset shadow (`inset` 1) is
// drawn inside the box it's of (`outer`, with `outer_radii`), where the shadow's own box (`bounds`, moved and shrunk)
// doesn't cover it.
struct Shadow {
    @location(0) blur_radius: f32,
    @location(1) bounds: vec4<f32>,
    @location(2) corner_radii: vec4<f32>,
    @location(3) mask_bounds: vec4<f32>,
    @location(4) mask_radii: vec4<f32>,
    @location(5) color: vec4<f32>,
    @location(6) rotation_scale: vec4<f32>,
    @location(7) translation: vec2<f32>,
    @location(8) inset: u32,
    @location(9) outer: vec4<f32>,
    @location(10) outer_radii: vec4<f32>,
}

struct ShadowVarying {
    @builtin(position) position: vec4<f32>,
    @location(0) @interpolate(flat) color: vec4<f32>,
    @location(1) @interpolate(flat) inset: u32,
    @location(2) @interpolate(flat) blur_radius: f32,
    //TODO: use `clip_distance` once Naga supports it
    @location(3) clip_distances: vec4<f32>,
    @location(4) local: vec2<f32>,
    @location(5) @interpolate(flat) mask_radii: vec4<f32>,
    @location(6) @interpolate(flat) bounds: vec4<f32>,
    @location(7) @interpolate(flat) corner_radii: vec4<f32>,
    @location(8) @interpolate(flat) outer: vec4<f32>,
    @location(9) @interpolate(flat) outer_radii: vec4<f32>,
}

// A shadow, drawn as a frame (a triangle strip of ten vertices, round from its top left, each corner outside then
// inside) around where it's surely clear: the box under a shadow outside it, or the middle of an inset one past its
// blur and corners. Most of a large box's shadow is the box, which isn't drawn at all, rather than passed over.
@vertex
fn vs_shadow(@builtin(vertex_index) vertex_id: u32, shadow: Shadow) -> ShadowVarying {
    let bounds = shadow_bounds(shadow);
    let corner = (vertex_id / 2u) % 4u;
    let outer = vec2<f32>(f32(corner == 1u || corner == 2u), f32(corner >= 2u));
    var hole: Bounds;
    if (shadow.inset != 0u) {
        let radii = shadow.corner_radii;
        let clear = 3.0 * shadow.blur_radius + max(max(radii.x, radii.y), max(radii.z, radii.w)) + 0.5;
        hole = Bounds(shadow.bounds.xy + clear, shadow.bounds.zw - 2.0 * clear);
    } else {
        let radii = shadow.outer_radii;
        let clear = max(max(radii.x, radii.y), max(radii.z, radii.w)) + 0.5;
        hole = Bounds(shadow.outer.xy + clear, shadow.outer.zw - 2.0 * clear);
    }
    // Where there's no hole inside what's drawn, the inside corners meet in its middle, and the frame is all of it.
    let low = max(hole.origin, bounds.origin);
    let high = min(hole.origin + hole.size, bounds.origin + bounds.size);
    var inner = vec2<f32>(0.5);
    if (all(high > low)) {
        inner = (mix(low, high, outer) - bounds.origin) / bounds.size;
    }
    let unit_vertex = select(inner, outer, vertex_id % 2u == 0u);
    return shadow_varying(unit_vertex, bounds, shadow);
}

// A shadow drawn whole, a quad, as its tile is (`fs_shadow_coverage`).
@vertex
fn vs_shadow_whole(@builtin(vertex_index) vertex_id: u32, shadow: Shadow) -> ShadowVarying {
    let unit_vertex = vec2<f32>(f32(vertex_id & 1u), 0.5 * f32(vertex_id & 2u));
    return shadow_varying(unit_vertex, shadow_bounds(shadow), shadow);
}

// Where a shadow's drawn: its box grown by its blur, or an inset one's box it's inside.
fn shadow_bounds(shadow: Shadow) -> Bounds {
    if (shadow.inset != 0u) {
        return bounds_of(shadow.outer);
    }
    let margin = 3.0 * shadow.blur_radius;
    return Bounds(shadow.bounds.xy - vec2<f32>(margin), shadow.bounds.zw + 2.0 * vec2<f32>(margin));
}

fn shadow_varying(unit_vertex: vec2<f32>, bounds: Bounds, shadow: Shadow) -> ShadowVarying {
    let transformation = transformation_of(shadow.rotation_scale, shadow.translation);
    var out = ShadowVarying();
    out.position = to_device_position_transformed(unit_vertex, bounds, transformation);
    out.local = unit_vertex * vec2<f32>(bounds.size) + bounds.origin;
    out.color = hsla_to_rgba(shadow.color);
    out.inset = shadow.inset;
    out.blur_radius = shadow.blur_radius;
    out.bounds = shadow.bounds;
    out.corner_radii = shadow.corner_radii;
    out.outer = shadow.outer;
    out.outer_radii = shadow.outer_radii;
    out.clip_distances = distance_from_clip_rect_transformed(unit_vertex, bounds, bounds_of(shadow.mask_bounds), transformation);
    out.mask_radii = shadow.mask_radii;
    return out;
}

@fragment
fn fs_shadow(input: ShadowVarying) -> @location(0) vec4<f32> {
    // Alpha clip first, since we don't have `clip_distance`.
    let mask = mask_coverage(input.clip_distances, input.mask_radii);
    if (mask <= 0.0) {
        return vec4<f32>(0.0);
    }

    let outside = quad_sdf(input.local, bounds_of(input.outer), corners_of(input.outer_radii));
    if (input.inset != 0u) {
        // Inside its box, where its own box isn't.
        if (outside >= 0.5) {
            return vec4<f32>(0.0);
        }
        return masked(blend_color_dithered(input.color, saturate(0.5 - outside) * (1.0 - shadow_coverage(input.local, input)), input.position.xy, input.bounds.xy), mask);
    }
    // Outside its box, as CSS draws a shadow: a box with no fill of its own, a field's, shows none of it. Most of
    // what a large box's shadow covers is the box, which is passed over before its blur is worked out.
    if (outside <= -0.5) {
        return vec4<f32>(0.0);
    }
    return masked(blend_color_dithered(input.color, shadow_coverage(input.local, input) * saturate(0.5 + outside), input.position.xy, input.bounds.xy), mask);
}

// A shadow's tile: how much of each point its box covers, blurred, alone (`tiled` in renderer.rs).
@fragment
fn fs_shadow_coverage(input: ShadowVarying) -> @location(0) vec4<f32> {
    return vec4<f32>(shadow_coverage(input.local, input));
}

// A shadow drawn from its tile: each corner as the tile has it, and between them the tile's middle, which along an
// edge is the same however far the other edge is. Along an axis no longer than two corners, its tile's box is as long
// as its own, and drawn as it is. Outside its box only, as `fs_shadow` draws one.
@fragment
fn fs_shadow_tile(input: ShadowVarying) -> @location(0) vec4<f32> {
    let mask = mask_coverage(input.clip_distances, input.mask_radii);
    if (mask <= 0.0) {
        return vec4<f32>(0.0);
    }
    let outside = quad_sdf(input.local, bounds_of(input.outer), corners_of(input.outer_radii));
    if (outside <= -0.5) {
        return vec4<f32>(0.0);
    }
    let radii = input.corner_radii;
    let size = input.bounds.zw;
    // Its tile is its blur and its box's, each to a quarter of a pixel, as `tiled` in shadows.rs makes it.
    let tile = quarter(min(size, vec2<f32>(2.0 * (max(max(radii.x, radii.y), max(radii.z, radii.w)) + 3.0 * input.blur_radius))));
    let margin = 3.0 * quarter(vec2<f32>(input.blur_radius)).x;
    let corner = tile / 2.0;
    let along = input.local - input.bounds.xy;
    let point = select(select(corner, along - (size - tile), along > size - corner), along, along < corner);
    let uv = (point + margin) / vec2<f32>(textureDimensions(t_sprite));
    let alpha = textureSampleLevel(t_sprite, s_sprite, uv, 0.0).r;
    return masked(blend_color_dithered(input.color, alpha * saturate(0.5 + outside), input.position.xy, input.bounds.xy), mask);
}

// `value` to the nearest quarter of a device pixel, as `quarter` in shadows.rs has it.
fn quarter(value: vec2<f32>) -> vec2<f32> {
    return floor(value * 4.0 + 0.5) / 4.0;
}

// How much of `point` a shadow's box covers, blurred.
fn shadow_coverage(point: vec2<f32>, shadow: ShadowVarying) -> f32 {
    let bounds = bounds_of(shadow.bounds);
    let corner_radii = corners_of(shadow.corner_radii);
    // Not blurred, it's its box, its edge smoothed as a quad's.
    if (shadow.blur_radius <= 0.0) {
        return saturate(0.5 - quad_sdf(point, bounds, corner_radii));
    }
    let half_size = bounds.size / 2.0;
    let center = bounds.origin + half_size;
    let center_to_point = point - center;

    let corner_radius = pick_corner_radius(center_to_point, corner_radii);

    // The signal is only non-zero in a limited range, so don't waste samples
    let low = center_to_point.y - half_size.y;
    let high = center_to_point.y + half_size.y;
    let start = clamp(-3.0 * shadow.blur_radius, low, high);
    let end = clamp(3.0 * shadow.blur_radius, low, high);

    // Accumulate samples (we can get away with surprisingly few samples)
    let step = (end - start) / 4.0;
    var y = start + step * 0.5;
    var alpha = 0.0;
    for (var i = 0; i < 4; i += 1) {
        let blur = blur_along_x(center_to_point.x, center_to_point.y - y,
            shadow.blur_radius, corner_radius, half_size);
        alpha +=  blur * gaussian(y, shadow.blur_radius) * step;
        y += step;
    }
    return alpha;
}

// --- underlines --- //

// An underline, as its instance's vertex data holds it (`Instance` in scene.rs).
struct Underline {
    @location(0) bounds: vec4<f32>,
    @location(1) mask_bounds: vec4<f32>,
    @location(2) mask_radii: vec4<f32>,
    @location(3) color: vec4<f32>,
    @location(4) thickness: f32,
    @location(5) wavy: u32,
}

struct UnderlineVarying {
    @builtin(position) position: vec4<f32>,
    @location(0) @interpolate(flat) color: vec4<f32>,
    @location(1) @interpolate(flat) wavy: u32,
    @location(2) @interpolate(flat) thickness: f32,
    @location(6) @interpolate(flat) height: f32,
    //TODO: use `clip_distance` once Naga supports it
    @location(3) clip_distances: vec4<f32>,
    @location(4) @interpolate(flat) mask_radii: vec4<f32>,
    // Where in its box, from its top left: the fragment's own position is the viewport's, which a tile's cell moves.
    @location(5) local: vec2<f32>,
}

@vertex
fn vs_underline(@builtin(vertex_index) vertex_id: u32, underline: Underline) -> UnderlineVarying {
    let unit_vertex = vec2<f32>(f32(vertex_id & 1u), 0.5 * f32(vertex_id & 2u));
    let bounds = bounds_of(underline.bounds);

    var out = UnderlineVarying();
    out.position = to_device_position(unit_vertex, bounds);
    out.color = hsla_to_rgba(underline.color);
    out.wavy = underline.wavy;
    out.thickness = underline.thickness;
    out.height = bounds.size.y;
    out.clip_distances = distance_from_clip_rect(unit_vertex, bounds, bounds_of(underline.mask_bounds));
    out.mask_radii = underline.mask_radii;
    out.local = unit_vertex * bounds.size;
    return out;
}

@fragment
fn fs_underline(input: UnderlineVarying) -> @location(0) vec4<f32> {
    const WAVE_FREQUENCY: f32 = 2.0;
    const WAVE_HEIGHT_RATIO: f32 = 0.8;

    // Alpha clip first, since we don't have `clip_distance`.
    let mask = mask_coverage(input.clip_distances, input.mask_radii);
    if (mask <= 0.0) {
        return vec4<f32>(0.0);
    }

    if ((input.wavy & 0xFFu) == 0u)
    {
        return masked(blend_color(input.color, 1.0), mask);
    }

    let half_thickness = input.thickness * 0.5;

    let st = input.local / input.height - vec2<f32>(0.0, 0.5);
    let frequency = M_PI_F * WAVE_FREQUENCY * input.thickness / input.height;
    let amplitude = (input.thickness * WAVE_HEIGHT_RATIO) / input.height;

    let sine = sin(st.x * frequency) * amplitude;
    let dSine = cos(st.x * frequency) * amplitude * frequency;
    let distance = (st.y - sine) / sqrt(1.0 + dSine * dSine);
    let distance_in_pixels = distance * input.height;
    let distance_from_top_border = distance_in_pixels - half_thickness;
    let distance_from_bottom_border = distance_in_pixels + half_thickness;
    let alpha = saturate(0.5 - max(-distance_from_bottom_border, distance_from_top_border));
    return masked(blend_color(input.color, alpha), mask);
}

// --- monochrome sprites --- //

// A monochrome sprite, as its instance's vertex data holds it (`Instance` in scene.rs): its tile is its box in the
// atlas's texels.
struct MonochromeSprite {
    @location(0) bounds: vec4<f32>,
    @location(1) mask_bounds: vec4<f32>,
    @location(2) mask_radii: vec4<f32>,
    @location(3) color: vec4<f32>,
    @location(4) tile: vec4<i32>,
    @location(5) rotation_scale: vec4<f32>,
    @location(6) translation: vec2<f32>,
}

struct MonoSpriteVarying {
    @builtin(position) position: vec4<f32>,
    @location(0) tile_position: vec2<f32>,
    @location(1) @interpolate(flat) color: vec4<f32>,
    @location(2) @interpolate(flat) tile: vec4<f32>,
    @location(3) clip_distances: vec4<f32>,
    @location(4) @interpolate(flat) mask_radii: vec4<f32>,
}

@vertex
fn vs_mono_sprite(@builtin(vertex_index) vertex_id: u32, sprite: MonochromeSprite) -> MonoSpriteVarying {
    let unit_vertex = vec2<f32>(f32(vertex_id & 1u), 0.5 * f32(vertex_id & 2u));
    let bounds = bounds_of(sprite.bounds);
    let transformation = transformation_of(sprite.rotation_scale, sprite.translation);
    let tile = vec4<f32>(sprite.tile);

    var out = MonoSpriteVarying();
    out.position = to_device_position_transformed(unit_vertex, bounds, transformation);

    out.tile_position = to_tile_position(unit_vertex, tile);
    out.tile = tile;
    out.color = hsla_to_rgba(sprite.color);
    out.clip_distances = distance_from_clip_rect_transformed(unit_vertex, bounds, bounds_of(sprite.mask_bounds), transformation);
    out.mask_radii = sprite.mask_radii;
    return out;
}

@fragment
fn fs_mono_sprite(input: MonoSpriteVarying) -> @location(0) vec4<f32> {
    let sample = textureSample(t_sprite, s_sprite, within_tile(input.tile_position, input.tile.xy, input.tile.zw)).r;
    let alpha_corrected = apply_contrast_and_gamma_correction(sample, input.color.rgb, gamma_params.grayscale_enhanced_contrast, gamma_params.gamma_ratios);

    // Alpha clip after using the derivatives.
    let mask = mask_coverage(input.clip_distances, input.mask_radii);
    if (mask <= 0.0) {
        return vec4<f32>(0.0);
    }

    // convert to srgb space as the rest of the code (output swapchain) expects that
    return masked(blend_color(input.color, alpha_corrected), mask);
}

// --- polychrome sprites --- //

// A polychrome sprite, as its instance's vertex data holds it (`Instance` in scene.rs): its tile is its box in the
// atlas's texels.
struct PolychromeSprite {
    @location(0) grayscale: u32,
    @location(1) opacity: f32,
    @location(2) bounds: vec4<f32>,
    @location(3) mask_bounds: vec4<f32>,
    @location(4) mask_radii: vec4<f32>,
    @location(5) corner_radii: vec4<f32>,
    @location(6) tile: vec4<i32>,
    @location(7) rotation_scale: vec4<f32>,
    @location(8) translation: vec2<f32>,
}

struct PolySpriteVarying {
    @builtin(position) position: vec4<f32>,
    @location(0) tile_position: vec2<f32>,
    @location(1) @interpolate(flat) grayscale: u32,
    @location(2) @interpolate(flat) opacity: f32,
    @location(6) @interpolate(flat) bounds: vec4<f32>,
    @location(7) @interpolate(flat) corner_radii: vec4<f32>,
    @location(8) @interpolate(flat) tile: vec4<f32>,
    @location(3) clip_distances: vec4<f32>,
    @location(4) local: vec2<f32>,
    @location(5) @interpolate(flat) mask_radii: vec4<f32>,
}

@vertex
fn vs_poly_sprite(@builtin(vertex_index) vertex_id: u32, sprite: PolychromeSprite) -> PolySpriteVarying {
    let unit_vertex = vec2<f32>(f32(vertex_id & 1u), 0.5 * f32(vertex_id & 2u));
    let bounds = bounds_of(sprite.bounds);
    let transformation = transformation_of(sprite.rotation_scale, sprite.translation);
    let tile = vec4<f32>(sprite.tile);

    var out = PolySpriteVarying();
    out.position = to_device_position_transformed(unit_vertex, bounds, transformation);
    out.local = unit_vertex * vec2<f32>(bounds.size) + bounds.origin;
    out.tile_position = to_tile_position(unit_vertex, tile);
    out.grayscale = sprite.grayscale;
    out.opacity = sprite.opacity;
    out.bounds = sprite.bounds;
    out.corner_radii = sprite.corner_radii;
    out.tile = tile;
    out.clip_distances = distance_from_clip_rect_transformed(unit_vertex, bounds, bounds_of(sprite.mask_bounds), transformation);
    out.mask_radii = sprite.mask_radii;
    return out;
}

// What tile `tile` shows at `uv` (in its atlas texture, 0 to 1), filtered as a mipmapped texture is, trilinear: its
// texels as they are where it's drawn as large as they are or larger, and where it's drawn smaller, blended toward its
// next mip level, each texel of which is the average of four of its own, which one bilinear tap where the four meet
// gives. A picture is decoded at most twice as large as it's shown (`view::paint::decode`), so that level is all it
// needs; with one tap of its own, it'd skip texels, and a picture drawn smaller would shimmer as it moved.
fn sample_mipmapped(uv: vec2<f32>, tile: vec4<f32>) -> vec4<f32> {
    let atlas_size = vec2<f32>(textureDimensions(t_sprite, 0));
    let texel = uv * atlas_size;
    let toward = saturate(log2(max(length(dpdx(texel)), length(dpdy(texel)))));
    let level0 = textureSampleLevel(t_sprite, s_sprite, within_tile(uv, tile.xy, tile.zw), 0.0);
    // Drawn at its size, give or take the float's rounding, it's its texels.
    if (toward < 1.0 / 256.0) {
        return level0;
    }
    // Its texels are paired from the tile's first inside its clear pixel all round (`pictures::tiled`), and each tap
    // stays where its four texels are the tile's.
    let first = tile.xy + 1.0;
    let last = tile.xy + tile.zw - 1.0;
    let at = (texel - first) / 2.0 - 0.5;
    let base = floor(at);
    let part = at - base;
    let corner = first + 2.0 * base + 1.0;
    let t00 = textureSampleLevel(t_sprite, s_sprite, clamp(corner, first, last) / atlas_size, 0.0);
    let t10 = textureSampleLevel(t_sprite, s_sprite, clamp(corner + vec2<f32>(2.0, 0.0), first, last) / atlas_size, 0.0);
    let t01 = textureSampleLevel(t_sprite, s_sprite, clamp(corner + vec2<f32>(0.0, 2.0), first, last) / atlas_size, 0.0);
    let t11 = textureSampleLevel(t_sprite, s_sprite, clamp(corner + 2.0, first, last) / atlas_size, 0.0);
    let level1 = mix(mix(t00, t10, part.x), mix(t01, t11, part.x), part.y);
    return mix(level0, level1, toward);
}

@fragment
fn fs_poly_sprite(input: PolySpriteVarying) -> @location(0) vec4<f32> {
    // Its texture holds blue, green, red and alpha, as pictures and emoji are given (`Atlas`).
    let sample = sample_mipmapped(input.tile_position, input.tile).bgra;
    // Alpha clip after using the derivatives.
    let mask = mask_coverage(input.clip_distances, input.mask_radii);
    if (mask <= 0.0) {
        return vec4<f32>(0.0);
    }

    let distance = quad_sdf(input.local, bounds_of(input.bounds), corners_of(input.corner_radii));

    // The atlas holds it premultiplied (`Atlas`), as its texels are filtered: grey of a premultiplied colour is the
    // premultiplied grey.
    var color = sample;
    if (input.grayscale != 0u) {
        let grayscale = dot(color.rgb, GRAYSCALE_FACTORS);
        color = vec4<f32>(vec3<f32>(grayscale), sample.a);
    }
    return masked(color * (input.opacity * saturate(0.5 - distance)), mask);
}


// --- backdrops (ours: what's behind a node, blurred and saturated, as Apple's materials draw it) --- //

// A backdrop, as its instance's vertex data holds it (`Instance` in scene.rs).
struct Backdrop {
    @location(0) opacity: f32,
    @location(1) saturation: f32,
    @location(2) bounds: vec4<f32>,
    @location(3) mask_bounds: vec4<f32>,
    @location(4) mask_radii: vec4<f32>,
    @location(5) corner_radii: vec4<f32>,
}

struct BlurParams {
    // One texel along the way this pass blurs, in the source's coordinates (0 to 1); shrinking, one texel each way.
    step: vec2<f32>,
    // The Gaussian's sigma, in the source's texels.
    sigma: f32,
    // With no `sigma`, how many of the source's texels each way one of the target's is.
    shrink: f32,
}
@group(1) @binding(0) var<uniform> blur: BlurParams;

struct BlurVarying {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
}

// A triangle strip over the whole target.
@vertex
fn vs_blur(@builtin(vertex_index) vertex_id: u32) -> BlurVarying {
    let unit_vertex = vec2<f32>(f32(vertex_id & 1u), 0.5 * f32(vertex_id & 2u));
    var out = BlurVarying();
    out.position = vec4<f32>(unit_vertex.x * 2.0 - 1.0, 1.0 - unit_vertex.y * 2.0, 0.0, 1.0);
    out.uv = unit_vertex;
    return out;
}

// Nothing, replacing what's there: what of a frame a scissor leaves is cleared, to be drawn again on the frame before
// (`Renderer::draw_run`).
@fragment
fn fs_clear() -> @location(0) vec4<f32> {
    return vec4<f32>(0.0);
}

// The texel under it, as it is: a frame drawn on its canvas, put on an image that can't be copied into
// (`Renderer::put`).
@fragment
fn fs_put(input: BlurVarying) -> @location(0) vec4<f32> {
    return textureLoad(t_sprite, vec2<i32>(input.position.xy), 0);
}

// One way of a separable Gaussian: two taps a sample, between texels, for linear filtering to weigh. With no
// `sigma`, it's the average of the `shrink` × `shrink` texels under each: a tap at the middle of each 2 × 2 of them,
// which linear filtering averages, as halving the source that many times over did. The passes average colours
// weighed by their alpha (premultiplied, as every target holds them), so what isn't drawn, past a rounded corner
// that cuts what's in it, adds nothing, as it would not behind a browser's backdrop-filter clipped to its box.
@fragment
fn fs_blur(input: BlurVarying) -> @location(0) vec4<f32> {
    if (blur.sigma <= 0.0) {
        let taps = max(i32(blur.shrink) / 2, 1);
        var sum = vec4<f32>(0.0);
        for (var y = 0; y < taps; y++) {
            for (var x = 0; x < taps; x++) {
                let offset = vec2<f32>(f32(2 * x + 1 - taps), f32(2 * y + 1 - taps));
                sum += textureSample(t_sprite, s_sprite, input.uv + blur.step * offset);
            }
        }
        return sum / f32(taps * taps);
    }
    let sigma = max(blur.sigma, 0.5);
    let reach = min(i32(ceil(sigma * 3.0)), 48);
    var sum = textureSample(t_sprite, s_sprite, input.uv);
    var total = 1.0;
    for (var i = 1; i <= reach; i += 2) {
        let a = f32(i);
        let b = a + 1.0;
        let wa = exp(-0.5 * a * a / (sigma * sigma));
        let wb = exp(-0.5 * b * b / (sigma * sigma));
        let w = wa + wb;
        let offset = (a * wa + b * wb) / w;
        sum += (textureSample(t_sprite, s_sprite, input.uv + blur.step * offset) + textureSample(t_sprite, s_sprite, input.uv - blur.step * offset)) * w;
        total += 2.0 * w;
    }
    return sum / total;
}

struct BackdropVarying {
    @builtin(position) position: vec4<f32>,
    @location(0) @interpolate(flat) opacity: f32,
    @location(1) clip_distances: vec4<f32>,
    @location(2) @interpolate(flat) mask_radii: vec4<f32>,
    @location(3) @interpolate(flat) saturation: f32,
    @location(4) @interpolate(flat) bounds: vec4<f32>,
    @location(5) @interpolate(flat) corner_radii: vec4<f32>,
}

@vertex
fn vs_backdrop(@builtin(vertex_index) vertex_id: u32, backdrop: Backdrop) -> BackdropVarying {
    let unit_vertex = vec2<f32>(f32(vertex_id & 1u), 0.5 * f32(vertex_id & 2u));
    let bounds = bounds_of(backdrop.bounds);
    var out = BackdropVarying();
    out.position = to_device_position(unit_vertex, bounds);
    out.opacity = backdrop.opacity;
    out.saturation = backdrop.saturation;
    out.bounds = backdrop.bounds;
    out.corner_radii = backdrop.corner_radii;
    out.clip_distances = distance_from_clip_rect(unit_vertex, bounds, bounds_of(backdrop.mask_bounds));
    out.mask_radii = backdrop.mask_radii;
    return out;
}

@fragment
fn fs_backdrop(input: BackdropVarying) -> @location(0) vec4<f32> {
    let uv = input.position.xy / globals.viewport_size;
    let blurred = textureSample(t_sprite, s_sprite, uv);
    let mask = mask_coverage(input.clip_distances, input.mask_radii);
    if (mask <= 0.0) {
        return vec4<f32>(0.0);
    }
    // What's behind, the colour of what's drawn there: the blur's average is weighed by alpha.
    let sample = vec4<f32>(blurred.rgb / max(blurred.a, 1e-4), 1.0);
    let distance = quad_sdf(input.position.xy + globals.origin, bounds_of(input.bounds), corners_of(input.corner_radii));
    // Saturated as CSS's `saturate()`: away from its luminance, by the factor.
    let luminance = dot(sample.rgb, GRAYSCALE_FACTORS);
    let color = vec4<f32>(clamp(mix(vec3<f32>(luminance), sample.rgb, input.saturation), vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
    return masked(blend_color_dithered(color, saturate(0.5 - distance) * input.opacity, input.position.xy, input.bounds.xy), mask);
}

// --- rasters (ours: a layer drawn once into a texture of its own, and drawn as that, as a compositor draws one) --- //

// A raster, as its instance's vertex data holds it (`Instance` in scene.rs).
struct Raster {
    @location(0) opacity: f32,
    @location(1) bounds: vec4<f32>,
    @location(2) mask_bounds: vec4<f32>,
    @location(3) mask_radii: vec4<f32>,
    @location(4) rotation_scale: vec4<f32>,
    @location(5) translation: vec2<f32>,
    @location(6) slot: vec4<f32>,
    @location(7) blur: vec2<f32>,
}

struct RasterVarying {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) @interpolate(flat) opacity: f32,
    @location(2) clip_distances: vec4<f32>,
    @location(3) @interpolate(flat) mask_radii: vec4<f32>,
    @location(4) @interpolate(flat) slot: vec4<f32>,
    // How far it's blurred across and down, in texels.
    @location(5) @interpolate(flat) blur: vec2<f32>,
}

@vertex
fn vs_raster(@builtin(vertex_index) vertex_id: u32, raster: Raster) -> RasterVarying {
    let unit_vertex = vec2<f32>(f32(vertex_id & 1u), 0.5 * f32(vertex_id & 2u));
    let bounds = bounds_of(raster.bounds);
    let transformation = transformation_of(raster.rotation_scale, raster.translation);
    var out = RasterVarying();
    out.position = to_device_position_transformed(unit_vertex, bounds, transformation);
    out.uv = unit_vertex;
    out.opacity = raster.opacity;
    out.slot = raster.slot;
    // Its blur is in the pixels it's drawn in; its image is read in its own, which it's drawn grown or shrunk from.
    out.blur = raster.blur * raster.slot.zw / max(bounds.size, vec2<f32>(1.0));
    out.clip_distances = distance_from_clip_rect_transformed(unit_vertex, bounds, bounds_of(raster.mask_bounds), transformation);
    out.mask_radii = raster.mask_radii;
    return out;
}

// How many taps a blur takes each side of the middle, along one axis alone and along each of two.
const BLUR_TAPS_ONE: i32 = 32;
const BLUR_TAPS_TWO: i32 = 7;

// A Gaussian's weight `distance` from its middle, its sigma `sigma`.
fn blur_weight(distance: f32, sigma: f32) -> f32 {
    return exp(-0.5 * distance * distance / (sigma * sigma));
}

// The image's texel at `at` (in its texture's), held within its slot, so what's drawn beside it never shows in it.
fn raster_tap(at: vec2<f32>, slot: vec4<f32>) -> vec4<f32> {
    let held = clamp(at, slot.xy + 0.5, slot.xy + slot.zw - 0.5);
    return textureSampleLevel(t_sprite, s_sprite, held / vec2<f32>(textureDimensions(t_sprite)), 0.0);
}

// The image at `at`, blurred by a Gaussian `sigma` texels wide across and down, which is separable and read as taps
// along each axis that's blurred, spaced so the taps reach three sigma; both axes at once read a grid of them, fewer
// to a side. Premultiplied, as the image is, so what's clear blurs in as clear.
fn raster_blurred(at: vec2<f32>, slot: vec4<f32>, sigma: vec2<f32>) -> vec4<f32> {
    let across = sigma.x > 0.25;
    let down = sigma.y > 0.25;
    if (!across && !down) {
        return raster_tap(at, slot);
    }
    let taps = select(BLUR_TAPS_ONE, BLUR_TAPS_TWO, across && down);
    let step = vec2<f32>(max(1.0, 3.0 * sigma.x / f32(taps)), max(1.0, 3.0 * sigma.y / f32(taps)));
    let reach = vec2<i32>(select(0, taps, across), select(0, taps, down));
    var sum = vec4<f32>(0.0);
    var total = 0.0;
    for (var j = -reach.y; j <= reach.y; j++) {
        let wy = select(1.0, blur_weight(f32(j) * step.y, sigma.y), down);
        for (var i = -reach.x; i <= reach.x; i++) {
            let weight = wy * select(1.0, blur_weight(f32(i) * step.x, sigma.x), across);
            sum += weight * raster_tap(at + vec2<f32>(f32(i) * step.x, f32(j) * step.y), slot);
            total += weight;
        }
    }
    return sum / total;
}

// Its texture holds what was drawn over nothing, premultiplied as every target is: it's drawn over what's there as it
// is, as opaque as the raster is.
// It's read from its slot in its texture, a tile's, which has a pixel of what's round it drawn round it, so grown or
// moved by a fraction of a pixel, tiles side by side blend into each other as one image would; or a picture's, alone
// in its texture, held to its edge by its sampler's clamp.
@fragment
fn fs_raster(input: RasterVarying) -> @location(0) vec4<f32> {
    let at = input.slot.xy + input.uv * input.slot.zw;
    let texel = select(
        textureSample(t_sprite, s_sprite, at / vec2<f32>(textureDimensions(t_sprite))),
        raster_blurred(at, input.slot, input.blur),
        input.blur.x > 0.25 || input.blur.y > 0.25,
    );
    let mask = mask_coverage(input.clip_distances, input.mask_radii);
    if (mask <= 0.0) {
        return vec4<f32>(0.0);
    }
    return texel * (input.opacity * mask);
}
