//! `resizeImage` in the UI library, for a page drawn natively, whose JS has no canvas: the same decode, resize and JPEG
//! encode on every system, with the `image` crate. A browser's page does it with its own canvas.
use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer, images::Image};
use image::{DynamicImage, ImageDecoder, ImageReader, RgbImage, codecs::jpeg::JpegEncoder};
use std::io::Cursor;

/// `file`'s picture upright (its EXIF orientation applied), at most `max` pixels on its long side, as a JPEG of
/// `quality` (0 to 100), flattened onto white where it has transparency, which a JPEG has none of. → none where the
/// picture is no larger than `max` and its JPEG would be no smaller than `file`: it's kept as it is.
pub fn resize_image(file: &[u8], max: u32, quality: u8) -> Result<Option<Vec<u8>>, String> {
    let mut decoder = ImageReader::new(Cursor::new(file)).with_guessed_format().map_err(|error| error.to_string())?.into_decoder().map_err(|error| error.to_string())?;
    let orientation = decoder.orientation().map_err(|error| error.to_string())?;
    let picture = DynamicImage::from_decoder(decoder).map_err(|error| error.to_string())?;
    let mut picture = flatten(picture);
    let (width, height) = picture.dimensions();
    let larger = width.max(height) > max;
    if larger {
        // The box is a square, so what orientation does to the sides doesn't change what fits it: it's applied to the
        // smaller picture, which is cheaper.
        let (width, height) = ((u64::from(width) * u64::from(max)).div_ceil(u64::from(width.max(height))) as u32, (u64::from(height) * u64::from(max)).div_ceil(u64::from(width.max(height))) as u32);
        let mut smaller = Image::new(width, height, fast_image_resize::PixelType::U8x3);
        Resizer::new().resize(&picture, &mut smaller, &ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Bilinear))).map_err(|error| error.to_string())?;
        picture = RgbImage::from_raw(width, height, smaller.into_vec()).ok_or("The resized picture's size is off")?;
    }
    let mut picture = DynamicImage::ImageRgb8(picture);
    picture.apply_orientation(orientation);
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, quality).encode_image(&picture).map_err(|error| error.to_string())?;
    Ok((larger || jpeg.len() < file.len()).then_some(jpeg))
}

/// The picture without transparency, as the browser's canvas fills it white before a JPEG is drawn from it.
fn flatten(picture: DynamicImage) -> RgbImage {
    if !picture.color().has_alpha() {
        return picture.into_rgb8();
    }
    let mut rgba = picture.into_rgba8();
    for pixel in rgba.pixels_mut() {
        let alpha = u16::from(pixel[3]);
        for channel in &mut pixel.0[..3] {
            *channel = ((u16::from(*channel) * alpha + 255 * (255 - alpha) + 127) / 255) as u8;
        }
    }
    DynamicImage::ImageRgba8(rgba).into_rgb8()
}
