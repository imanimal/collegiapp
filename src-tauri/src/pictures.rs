//! A note's drawings and pasted pictures as images an assistant can look at (`read_note` over the
//! bridge). A pasted PNG, JPEG, GIF or WebP goes as it is. A drawing is an SVG, which a chat can't
//! take, so it is painted on white as a PNG. One that won't render is listed under `missed`, and
//! the note still reads. The hosted connector does the same in `connector/pictures.js`.

use std::sync::OnceLock;

use base64::Engine;
use resvg::{tiny_skia, usvg};
use serde::Serialize;

/// At most this many pictures go with one note.
const MAX: usize = 8;
/// A drawing is scaled so its long edge is at most `EDGE` and its short edge at least `MIN` pixels.
const EDGE: f32 = 1400.0;
const MIN: f32 = 480.0;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Picture {
    /// Its stand-in's number: `(drawing:n)` in the note's text.
    pub n: usize,
    pub mime: String,
    /// base64
    pub data: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Pictures {
    pub images: Vec<Picture>,
    /// The stand-ins that couldn't be turned into a picture.
    pub missed: Vec<usize>,
}

/// The computer's fonts, found once (a drawing's labels are set in them).
fn fonts() -> &'static usvg::FontdbResolver {
    static FONTS: OnceLock<usvg::FontdbResolver> = OnceLock::new();
    FONTS.get_or_init(usvg::FontdbResolver::system)
}

fn draw(svg: &[u8]) -> Option<Vec<u8>> {
    let resolvers = usvg::Resolvers {
        font: fonts(),
        ..usvg::Resolvers::default()
    };
    let tree = usvg::Tree::from_data(svg, &usvg::Options::default(), &resolvers).ok()?;
    let (w, h) = (tree.size().width(), tree.size().height());
    if !(w > 0.0 && h > 0.0) {
        return None;
    }
    let k = (EDGE / w.max(h)).min((MIN / w.min(h)).max(1.0));
    let mut map = tiny_skia::Pixmap::new((w * k).round().max(1.0) as u32, (h * k).round().max(1.0) as u32)?;
    map.fill(tiny_skia::Color::WHITE);
    resvg::render(&tree, tiny_skia::Transform::from_scale(k, k), &mut map.as_mut());
    map.encode_png().ok()
}

/// `media` is the note's data addresses in stand-in order ([`collegiapp_core::notes::pack`]).
pub fn pictures(media: &[String]) -> Pictures {
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut out = Pictures::default();
    for (i, src) in media.iter().enumerate() {
        let n = i + 1;
        let part = src
            .strip_prefix("data:")
            .and_then(|s| s.split_once(";base64,"))
            .filter(|_| i < MAX);
        match part {
            Some((mime @ ("image/png" | "image/jpeg" | "image/gif" | "image/webp"), data)) => out.images.push(Picture {
                n,
                mime: mime.to_string(),
                data: data.to_string(),
            }),
            Some(("image/svg+xml", data)) => match b64.decode(data).ok().and_then(|svg| draw(&svg)) {
                Some(png) => out.images.push(Picture {
                    n,
                    mime: "image/png".into(),
                    data: b64.encode(png),
                }),
                None => out.missed.push(n),
            },
            _ => out.missed.push(n),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_drawing_becomes_a_png_and_a_photo_goes_as_it_is() {
        let b64 = base64::engine::general_purpose::STANDARD;
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100"><path d="M10 80 L100 10 L190 80 Z" fill="none" stroke="#c00" stroke-width="4"/></svg>"##;
        let media = vec![
            format!("data:image/svg+xml;base64,{}", b64.encode(svg)),
            "data:image/png;base64,iVBORw0KGgo=".to_string(),
            "data:image/svg+xml;base64,AAAA".to_string(),
        ];
        let p = pictures(&media);
        assert_eq!(p.missed, vec![3]);
        assert_eq!(p.images[1], Picture { n: 2, mime: "image/png".into(), data: "iVBORw0KGgo=".into() });
        let png = b64.decode(&p.images[0].data).unwrap();
        assert_eq!(&png[1..4], b"PNG");
        // 200 by 100 is scaled up until the short edge is readable
        assert_eq!(u32::from_be_bytes(png[16..20].try_into().unwrap()), 960);
    }
}
