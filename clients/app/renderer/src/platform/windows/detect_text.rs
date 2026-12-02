//! Where each word of a picture is, by Windows' own OCR (`Windows.Media.Ocr`) in the languages its person has installed:
//! `OcrWord.BoundingRect` a word, on the device.

use serde_json::{Value, json};
use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat, BitmapTransform, ColorManagementMode, ExifOrientationMode};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};

/// Finds where each word of the picture `image` is and tells `detected` (`Device::detect_text`), on a thread of its own.
pub fn detect_text(image: Vec<u8>, detected: Box<dyn FnOnce(Result<Value, String>) + Send>) {
    std::thread::spawn(move || {
        // Safety: this thread's own, which no other COM apartment is made on; an apartment it has already is no error.
        let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
        detected(read(&image).map_err(|error| error.message()));
    });
}

fn read(image: &[u8]) -> windows::core::Result<Value> {
    let stream = InMemoryRandomAccessStream::new()?;
    let writer = DataWriter::CreateDataWriter(&stream)?;
    writer.WriteBytes(image)?;
    writer.StoreAsync()?.join()?;
    writer.DetachStream()?;
    stream.Seek(0)?;
    let decoder = BitmapDecoder::CreateAsync(&stream)?.join()?;
    // The picture as it's shown: its EXIF orientation applied, which the decoder leaves unless it's told.
    let bitmap = decoder
        .GetSoftwareBitmapTransformedAsync(BitmapPixelFormat::Bgra8, BitmapAlphaMode::Premultiplied, &BitmapTransform::new()?, ExifOrientationMode::RespectExifOrientation, ColorManagementMode::DoNotColorManage)?
        .join()?;
    let engine = OcrEngine::TryCreateFromUserProfileLanguages()?;
    let mut texts = Vec::new();
    for line in engine.RecognizeAsync(&bitmap)?.join()?.Lines()? {
        for word in line.Words()? {
            let at = word.BoundingRect()?;
            texts.push(json!({"rawValue": word.Text()?.to_string(), "boundingBox": {"x": at.X, "y": at.Y, "width": at.Width, "height": at.Height}}));
        }
    }
    Ok(Value::Array(texts))
}
