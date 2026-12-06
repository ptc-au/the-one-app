//! `env.IMAGES`: native image and PDF rasterizer, following Cloudflare Workers' Images binding.
//!
//! Input and output bytes stay in the host's `Blobs` table (`bindings/mod.rs`), so photos and PDFs
//! never enter V8 unless JS explicitly reads them. All CPU work runs on tokio's blocking pool.

use std::collections::HashMap;
use std::io::Cursor;

use bytes::Bytes;
use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{PixmapSettings, RenderCache, RenderSettings};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::codecs::webp::WebPEncoder;
use image::imageops::{self, FilterType};
use image::{DynamicImage, GenericImageView, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Rgba, RgbaImage};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct InputOptions {
    #[serde(default)]
    page: usize,
    #[serde(default = "default_render")]
    render: u32,
}

fn default_render() -> u32 {
    1600
}

#[derive(Deserialize)]
struct Crop {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Step {
    Transform {
        width: Option<u32>,
        height: Option<u32>,
        fit: Option<String>,
        crop: Option<Crop>,
        rotate: Option<u16>,
    },
    DrawRect {
        left: f64,
        top: f64,
        right: f64,
        bottom: f64,
        fill: Option<String>,
    },
    DrawImage {
        blob: u64,
        #[serde(default)]
        input: InputOptions,
        #[serde(default)]
        steps: Vec<Step>,
        top: Option<i64>,
        left: Option<i64>,
        bottom: Option<i64>,
        right: Option<i64>,
        opacity: Option<f64>,
    },
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OutputOptions {
    format: Option<String>,
    quality: Option<u8>,
}

/// Collects every host blob ID referenced by an `env.IMAGES` call so we can clone their `Bytes`
/// handles on the isolate thread before entering `spawn_blocking`.
pub fn referenced_blobs(args: &Value) -> Vec<u64> {
    let mut ids = Vec::new();
    if let Some(id) = args["blob"].as_u64() {
        ids.push(id);
    }
    if let Some(blobs) = args["blobs"].as_array() {
        for b in blobs {
            if let Some(id) = b.as_u64() {
                ids.push(id);
            }
        }
    }
    collect_step_blobs(&args["steps"], &mut ids);
    ids
}

fn collect_step_blobs(steps: &Value, ids: &mut Vec<u64>) {
    let Some(arr) = steps.as_array() else { return };
    for step in arr {
        if let Some(id) = step["blob"].as_u64() {
            ids.push(id);
        }
        collect_step_blobs(&step["steps"], ids);
    }
}

/// Executes an `env.IMAGES` call on the blocking thread pool.
pub async fn run(args: Value, blobs: HashMap<u64, Bytes>) -> Result<(Value, Option<Bytes>), String> {
    tokio::task::spawn_blocking(move || run_sync(&args, &blobs))
        .await
        .map_err(|e| format!("images task failed: {e}"))?
}

fn run_sync(args: &Value, blobs: &HashMap<u64, Bytes>) -> Result<(Value, Option<Bytes>), String> {
    match args["op"].as_str().unwrap_or_default() {
        "info" => {
            let id = args["blob"].as_u64().ok_or("images.info needs a source")?;
            let bytes = blobs.get(&id).ok_or("images.info source blob not found")?;
            Ok((info(bytes)?, None))
        }
        "transform" => {
            let id = args["blob"].as_u64().ok_or("images.input needs a source")?;
            let input: InputOptions = serde_json::from_value(args["input"].clone()).unwrap_or_default();
            let steps: Vec<Step> = serde_json::from_value(args["steps"].clone()).map_err(|e| e.to_string())?;
            let output: OutputOptions = serde_json::from_value(args["output"].clone()).unwrap_or_default();
            let picture = eval(id, &input, &steps, blobs)?;
            let (width, height) = picture.dimensions();
            let (content_type, encoded) = encode(&picture, &output)?;
            Ok((json!({ "width": width, "height": height, "contentType": content_type }), Some(Bytes::from(encoded))))
        }
        "pdf" => {
            let list = args["blobs"].as_array().ok_or("images.pdf needs an array of pages")?;
            let mut pages = Vec::with_capacity(list.len());
            for item in list {
                let id = item.as_u64().ok_or("images.pdf page must be a blob")?;
                let bytes = blobs.get(&id).ok_or("images.pdf page blob not found")?;
                pages.push(bytes.as_ref());
            }
            let out = pdf_of(&pages)?;
            Ok((json!({ "width": 0, "height": 0, "contentType": "application/pdf" }), Some(Bytes::from(out))))
        }
        other => Err(format!("unknown images op: {other}")),
    }
}

fn info(file: &[u8]) -> Result<Value, String> {
    if file.starts_with(b"%PDF") {
        let pdf = Pdf::new(file.to_vec()).map_err(|e| format!("{e:?}"))?;
        let pages: Vec<Value> = pdf
            .pages()
            .iter()
            .map(|p| json!({ "typed": typed(p.page_stream().unwrap_or_default()) }))
            .collect();
        return Ok(json!({
            "format": "application/pdf",
            "fileSize": file.len(),
            "pages": pages,
        }));
    }
    let reader = ImageReader::new(Cursor::new(file)).with_guessed_format().map_err(|e| e.to_string())?;
    let format = match reader.format() {
        Some(ImageFormat::Jpeg) => "image/jpeg",
        Some(ImageFormat::Png) => "image/png",
        Some(ImageFormat::WebP) => "image/webp",
        Some(other) => return Err(format!("unsupported image format: {other:?}")),
        None => return Err("unrecognized image format".into()),
    };
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    let (mut width, mut height) = decoder.dimensions();
    if let Ok(orientation) = decoder.orientation() {
        use image::metadata::Orientation;
        if matches!(
            orientation,
            Orientation::Rotate90
                | Orientation::Rotate270
                | Orientation::Rotate90FlipH
                | Orientation::Rotate270FlipH
        ) {
            std::mem::swap(&mut width, &mut height);
        }
    }
    Ok(json!({
        "format": format,
        "width": width,
        "height": height,
        "fileSize": file.len(),
    }))
}

fn eval(blob_id: u64, input: &InputOptions, steps: &[Step], blobs: &HashMap<u64, Bytes>) -> Result<DynamicImage, String> {
    let bytes = blobs.get(&blob_id).ok_or("image source blob not found")?;
    let mut picture = open(bytes, input)?;
    for step in steps {
        match step {
            Step::Transform { width, height, fit, crop, rotate } => {
                if let Some(crop) = crop {
                    let (pw, ph) = (picture.width() as f64, picture.height() as f64);
                    let x = (crop.left.clamp(0.0, 1.0) * pw).round() as u32;
                    let y = (crop.top.clamp(0.0, 1.0) * ph).round() as u32;
                    let w = ((crop.right.clamp(0.0, 1.0) * pw).round() as u32).saturating_sub(x).max(1);
                    let h = ((crop.bottom.clamp(0.0, 1.0) * ph).round() as u32).saturating_sub(y).max(1);
                    picture = picture.crop_imm(x, y, w, h);
                }
                match rotate.unwrap_or(0) {
                    0 => {}
                    90 => picture = picture.rotate90(),
                    180 => picture = picture.rotate180(),
                    270 => picture = picture.rotate270(),
                    deg => return Err(format!("rotate must be 0, 90, 180 or 270, got {deg}")),
                }
                if width.is_some() || height.is_some() {
                    picture = resize(picture, *width, *height, fit.as_deref().unwrap_or("scale-down"))?;
                }
            }
            Step::DrawRect { left, top, right, bottom, fill } => {
                let color = parse_hex_color(fill.as_deref())?;
                let mut rgba = picture.to_rgba8();
                let (pw, ph) = (rgba.width() as f64, rgba.height() as f64);
                let x0 = (left.clamp(0.0, 1.0) * pw).floor() as u32;
                let x1 = ((right.clamp(0.0, 1.0) * pw).ceil() as u32).min(rgba.width());
                let y0 = (top.clamp(0.0, 1.0) * ph).floor() as u32;
                let y1 = ((bottom.clamp(0.0, 1.0) * ph).ceil() as u32).min(rgba.height());
                for y in y0..y1 {
                    for x in x0..x1 {
                        rgba.put_pixel(x, y, color);
                    }
                }
                picture = DynamicImage::ImageRgba8(rgba);
            }
            Step::DrawImage { blob, input: over_in, steps: over_steps, top, left, bottom, right, opacity } => {
                let mut overlay = eval(*blob, over_in, over_steps, blobs)?.to_rgba8();
                let opacity = opacity.unwrap_or(1.0).clamp(0.0, 1.0);
                if opacity < 1.0 {
                    for px in overlay.pixels_mut() {
                        px[3] = ((px[3] as f64) * opacity).round() as u8;
                    }
                }
                let mut base = picture.to_rgba8();
                let x = match (left, right) {
                    (Some(l), _) => *l,
                    (None, Some(r)) => base.width() as i64 - overlay.width() as i64 - *r,
                    (None, None) => (base.width() as i64 - overlay.width() as i64) / 2,
                };
                let y = match (top, bottom) {
                    (Some(t), _) => *t,
                    (None, Some(b)) => base.height() as i64 - overlay.height() as i64 - *b,
                    (None, None) => (base.height() as i64 - overlay.height() as i64) / 2,
                };
                imageops::overlay(&mut base, &overlay, x, y);
                picture = DynamicImage::ImageRgba8(base);
            }
        }
    }
    Ok(picture)
}

fn resize(picture: DynamicImage, width: Option<u32>, height: Option<u32>, fit: &str) -> Result<DynamicImage, String> {
    let (pw, ph) = (picture.width(), picture.height());
    let sx = width.map(|w| w.max(1) as f64 / pw as f64);
    let sy = height.map(|h| h.max(1) as f64 / ph as f64);
    match fit {
        "scale-down" | "contain" => {
            let scale = match (sx, sy) {
                (Some(x), Some(y)) => x.min(y),
                (Some(x), None) => x,
                (None, Some(y)) => y,
                (None, None) => return Ok(picture),
            };
            if fit == "scale-down" && scale >= 1.0 {
                return Ok(picture);
            }
            let nw = ((pw as f64 * scale).round() as u32).max(1);
            let nh = ((ph as f64 * scale).round() as u32).max(1);
            if nw == pw && nh == ph {
                return Ok(picture);
            }
            Ok(picture.resize_exact(nw, nh, FilterType::Lanczos3))
        }
        "cover" | "crop" => {
            let tw = width.unwrap_or(pw).max(1);
            let th = height.unwrap_or(ph).max(1);
            let scale = (tw as f64 / pw as f64).max(th as f64 / ph as f64);
            let scale = if fit == "crop" && scale > 1.0 { 1.0 } else { scale };
            let nw = ((pw as f64 * scale).round() as u32).max(tw);
            let nh = ((ph as f64 * scale).round() as u32).max(th);
            let scaled = picture.resize_exact(nw, nh, FilterType::Lanczos3);
            let cx = (nw - tw) / 2;
            let cy = (nh - th) / 2;
            Ok(scaled.crop_imm(cx, cy, tw, th))
        }
        "pad" => {
            let tw = width.unwrap_or(pw).max(1);
            let th = height.unwrap_or(ph).max(1);
            let scale = (tw as f64 / pw as f64).min(th as f64 / ph as f64);
            let nw = ((pw as f64 * scale).round() as u32).max(1);
            let nh = ((ph as f64 * scale).round() as u32).max(1);
            let scaled = picture.resize_exact(nw, nh, FilterType::Lanczos3).to_rgba8();
            let mut canvas = RgbaImage::from_pixel(tw, th, Rgba([255, 255, 255, 255]));
            imageops::overlay(&mut canvas, &scaled, ((tw - nw) / 2) as i64, ((th - nh) / 2) as i64);
            Ok(DynamicImage::ImageRgba8(canvas))
        }
        other => Err(format!("unsupported fit mode: {other}")),
    }
}

fn encode(picture: &DynamicImage, output: &OutputOptions) -> Result<(&'static str, Vec<u8>), String> {
    let format = output.format.as_deref().unwrap_or("image/jpeg");
    let mut out = Vec::new();
    match format {
        "image/jpeg" => {
            let quality = output.quality.unwrap_or(85).clamp(1, 100);
            JpegEncoder::new_with_quality(&mut out, quality)
                .encode_image(&picture.to_rgb8())
                .map_err(|e| e.to_string())?;
            Ok(("image/jpeg", out))
        }
        "image/png" => {
            let rgba = picture.to_rgba8();
            PngEncoder::new(&mut out)
                .write_image(&rgba, rgba.width(), rgba.height(), image::ExtendedColorType::Rgba8)
                .map_err(|e| e.to_string())?;
            Ok(("image/png", out))
        }
        "image/webp" => {
            let rgba = picture.to_rgba8();
            WebPEncoder::new_lossless(&mut out)
                .encode(&rgba, rgba.width(), rgba.height(), image::ExtendedColorType::Rgba8)
                .map_err(|e| e.to_string())?;
            Ok(("image/webp", out))
        }
        other => Err(format!("unsupported output format: {other}")),
    }
}

fn open(file: &[u8], options: &InputOptions) -> Result<DynamicImage, String> {
    if file.starts_with(b"%PDF") {
        return page(file, options);
    }
    let mut decoder = ImageReader::new(Cursor::new(file))
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .into_decoder()
        .map_err(|e| e.to_string())?;
    let orientation = decoder.orientation().map_err(|e| e.to_string())?;
    let mut picture = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    picture.apply_orientation(orientation);
    Ok(picture)
}

/// A PDF's page, drawn on white with its long side `options.render` pixels.
fn page(file: &[u8], options: &InputOptions) -> Result<DynamicImage, String> {
    let pdf = Pdf::new(file.to_vec()).map_err(|e| format!("{e:?}"))?;
    let pages = pdf.pages();
    let page = pages.get(options.page).ok_or("the PDF has no such page")?;
    let (width, height) = page.render_dimensions();
    let scale = options.render.max(1) as f32 / width.max(height).max(1.0);
    let pixmap = hayro::render(
        page,
        &RenderCache::new(),
        &InterpreterSettings::default(),
        &RenderSettings::default(),
        &PixmapSettings { x_scale: scale, y_scale: scale, bg_color: WHITE },
    );
    let picture = RgbaImage::from_raw(
        pixmap.width() as u32,
        pixmap.height() as u32,
        pixmap.data_as_u8_slice().to_vec(),
    )
    .ok_or("the page didn't draw")?;
    Ok(DynamicImage::ImageRgba8(picture))
}

fn parse_hex_color(hex: Option<&str>) -> Result<Rgba<u8>, String> {
    let Some(hex) = hex else { return Ok(Rgba([55, 55, 55, 255])) };
    let h = hex.strip_prefix('#').unwrap_or(hex);
    if h.len() == 6 {
        let r = u8::from_str_radix(&h[0..2], 16).map_err(|_| format!("invalid color {hex}"))?;
        let g = u8::from_str_radix(&h[2..4], 16).map_err(|_| format!("invalid color {hex}"))?;
        let b = u8::from_str_radix(&h[4..6], 16).map_err(|_| format!("invalid color {hex}"))?;
        Ok(Rgba([r, g, b, 255]))
    } else if h.len() == 8 {
        let r = u8::from_str_radix(&h[0..2], 16).map_err(|_| format!("invalid color {hex}"))?;
        let g = u8::from_str_radix(&h[2..4], 16).map_err(|_| format!("invalid color {hex}"))?;
        let b = u8::from_str_radix(&h[4..6], 16).map_err(|_| format!("invalid color {hex}"))?;
        let a = u8::from_str_radix(&h[6..8], 16).map_err(|_| format!("invalid color {hex}"))?;
        Ok(Rgba([r, g, b, a]))
    } else {
        Err(format!("invalid color {hex}"))
    }
}

/// Whether a page's drawing instructions show 20 characters of text or more: what its fonts print in `Tj` and `TJ`.
fn typed(stream: &[u8]) -> bool {
    let mut characters = 0usize;
    let mut i = 0;
    while i < stream.len() {
        match stream[i] {
            b'(' => {
                let mut depth = 1;
                i += 1;
                while i < stream.len() && depth > 0 {
                    match stream[i] {
                        b'\\' => i += 1,
                        b'(' => depth += 1,
                        b')' => depth -= 1,
                        byte if !byte.is_ascii_whitespace() => characters += 1,
                        _ => {}
                    }
                    i += 1;
                }
            }
            b'<' if stream.get(i + 1) != Some(&b'<') => {
                // A hex string: two bytes of glyph ids for each character.
                let end = stream[i..].iter().position(|&byte| byte == b'>').map_or(stream.len(), |at| i + at);
                characters += stream[i + 1..end].iter().filter(|byte| byte.is_ascii_hexdigit()).count() / 4;
                i = end + 1;
            }
            b'<' => i += 2,
            _ => i += 1,
        }
    }
    characters >= 20
}

/// A JPEG's dimensions and whether it's greyscale, from its SOF0-SOF2 frame header.
fn jpeg_frame(jpeg: &[u8]) -> Result<(u32, u32, bool), String> {
    if jpeg.len() >= 2 && jpeg[0] == 0xff && jpeg[1] == 0xd8 {
        let mut at = 2;
        while at + 4 <= jpeg.len() {
            if jpeg[at] != 0xff {
                break;
            }
            let marker = jpeg[at + 1];
            let size = ((jpeg[at + 2] as usize) << 8) | (jpeg[at + 3] as usize);
            if (0xc0..=0xc2).contains(&marker) && at + 9 < jpeg.len() {
                let height = ((jpeg[at + 5] as u32) << 8) | (jpeg[at + 6] as u32);
                let width = ((jpeg[at + 7] as u32) << 8) | (jpeg[at + 8] as u32);
                let gray = jpeg[at + 9] == 1;
                return Ok((width, height, gray));
            }
            if size < 2 {
                break;
            }
            at += 2 + size;
        }
    }
    Err("Only photos can be joined.".into())
}

/// Joins JPEGs into one PDF, a page each, A4 wide (595pt) and as tall as its photo.
fn pdf_of(photos: &[&[u8]]) -> Result<Vec<u8>, String> {
    let frames: Vec<(u32, u32, bool)> = photos.iter().map(|p| jpeg_frame(p)).collect::<Result<_, _>>()?;
    let mut out = Vec::new();
    out.extend_from_slice(b"%PDF-1.4\n");
    let mut offsets = Vec::with_capacity(2 + photos.len() * 3);

    let kids = (0..photos.len()).map(|i| format!("{} 0 R", 3 + i * 3)).collect::<Vec<_>>().join(" ");

    let mut push_obj = |n: usize, parts: &[&[u8]]| {
        offsets.push(out.len());
        out.extend_from_slice(format!("{n} 0 obj\n").as_bytes());
        for part in parts {
            out.extend_from_slice(part);
        }
        out.extend_from_slice(b"\nendobj\n");
    };

    push_obj(1, &[b"<< /Type /Catalog /Pages 2 0 R >>"]);
    let pages_dict = format!("<< /Type /Pages /Kids [{kids}] /Count {} >>", photos.len());
    push_obj(2, &[pages_dict.as_bytes()]);

    for (i, (&photo, &(width, height, gray))) in photos.iter().zip(&frames).enumerate() {
        let n = 3 + i * 3;
        let h = ((595.0 * height as f64) / width as f64).round() as u32;
        let draw = format!("q 595 0 0 {h} 0 0 cm /P Do Q");
        let page_dict = format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 {h}] /Resources << /XObject << /P {} 0 R >> >> /Contents {} 0 R >>",
            n + 2,
            n + 1
        );
        let content_stream = format!("<< /Length {} >>\nstream\n{draw}\nendstream", draw.len());
        let color_space = if gray { "DeviceGray" } else { "DeviceRGB" };
        let img_head = format!(
            "<< /Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /{color_space} /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
            photo.len()
        );
        push_obj(n, &[page_dict.as_bytes()]);
        push_obj(n + 1, &[content_stream.as_bytes()]);
        push_obj(n + 2, &[img_head.as_bytes(), photo, b"\nendstream"]);
    }

    let xref_at = out.len();
    let count = offsets.len() + 1;
    out.extend_from_slice(format!("xref\n0 {count}\n0000000000 65535 f \n").as_bytes());
    for offset in &offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!("trailer\n<< /Size {count} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n").as_bytes(),
    );
    Ok(out)
}
