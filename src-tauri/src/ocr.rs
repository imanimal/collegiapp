//! The text in a picture, read on this computer by Windows' own text recognition
//! (`Windows.Media.Ocr`, the engine Snipping Tool's text actions use): no model to download and
//! nothing leaves the machine. Quick add turns the lines into an item you check before adding
//! (engine.js `fromPicture`). Other systems say it isn't there yet.

use serde::Serialize;

/// One line of text, in reading order, with how tall its words are (pixels as read), so the UI
/// can take the biggest line for the title.
#[derive(Debug, Serialize)]
pub struct Line {
    pub text: String,
    pub h: f64,
}

/// The picture's bytes (PNG, JPEG, GIF, BMP, TIFF, WebP: what Windows can open) are the whole
/// request body: `invoke("read_picture", bytes)`.
#[tauri::command]
pub async fn read_picture(request: tauri::ipc::Request<'_>) -> Result<Vec<Line>, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("No picture came with it".into());
    };
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || read(&bytes))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(windows)]
fn read(bytes: &[u8]) -> Result<Vec<Line>, String> {
    win::read(bytes)
}

#[cfg(not(windows))]
fn read(_: &[u8]) -> Result<Vec<Line>, String> {
    Err("Reading pictures works in the Windows app for now".into())
}

#[cfg(windows)]
mod win {
    use super::Line;
    use windows::Graphics::Imaging::{
        BitmapAlphaMode, BitmapDecoder, BitmapInterpolationMode, BitmapPixelFormat,
        BitmapTransform, ColorManagementMode, ExifOrientationMode,
    };
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

    /// Small text reads better bigger: a picture under this many pixels on its long side is
    /// scaled up (at most twice), never past what the engine takes.
    const SMALL: f64 = 1600.0;

    pub fn read(bytes: &[u8]) -> Result<Vec<Line>, String> {
        let decoder = decode(bytes).map_err(|_| "Windows couldn't open that picture".to_string())?;
        let engine = OcrEngine::TryCreateFromUserProfileLanguages().map_err(|_| {
            "Windows has no text recognition for your language. Add a language with \
             \"Optical character recognition\" in Settings > Time & language > Language & region"
                .to_string()
        })?;
        recognize(&decoder, &engine).map_err(|e| format!("Couldn't read the picture · {}", e.message()))
    }

    fn decode(bytes: &[u8]) -> windows::core::Result<BitmapDecoder> {
        let stream = InMemoryRandomAccessStream::new()?;
        let writer = DataWriter::CreateDataWriter(&stream)?;
        writer.WriteBytes(bytes)?;
        writer.StoreAsync()?.join()?;
        writer.DetachStream()?;
        stream.Seek(0)?;
        BitmapDecoder::CreateAsync(&stream)?.join()
    }

    fn recognize(decoder: &BitmapDecoder, engine: &OcrEngine) -> windows::core::Result<Vec<Line>> {
        let (w, h) = (decoder.PixelWidth()? as f64, decoder.PixelHeight()? as f64);
        let long = w.max(h).max(1.0);
        let max = OcrEngine::MaxImageDimension()? as f64;
        let scale = (max / long).min(if long < SMALL { (SMALL / long).min(2.0) } else { 1.0 });
        let transform = BitmapTransform::new()?;
        transform.SetScaledWidth((w * scale).floor().max(1.0) as u32)?;
        transform.SetScaledHeight((h * scale).floor().max(1.0) as u32)?;
        transform.SetInterpolationMode(BitmapInterpolationMode::Fant)?;
        let bitmap = decoder
            .GetSoftwareBitmapTransformedAsync(
                BitmapPixelFormat::Bgra8,
                BitmapAlphaMode::Premultiplied,
                &transform,
                ExifOrientationMode::RespectExifOrientation,
                ColorManagementMode::DoNotColorManage,
            )?
            .join()?;
        let result = engine.RecognizeAsync(&bitmap)?.join()?;
        let mut out = Vec::new();
        for line in result.Lines()? {
            let text = line.Text()?.to_string_lossy();
            if text.trim().is_empty() {
                continue;
            }
            // the median word height, back in the picture's own pixels
            let mut hs: Vec<f64> = Vec::new();
            for word in line.Words()? {
                hs.push(word.BoundingRect()?.Height as f64 / scale);
            }
            hs.sort_by(f64::total_cmp);
            let h = hs.get(hs.len() / 2).copied().unwrap_or(0.0);
            out.push(Line { text, h: (h * 10.0).round() / 10.0 });
        }
        Ok(out)
    }
}
