//! Reads the tags already inside media files (ID3 in MP3, MP4/M4A atoms, FLAC/Ogg
//! Vorbis comments, …): title, artist, album, duration and the embedded cover.
//!
//! Used when indexing folders, so music that was ripped or bought elsewhere shows its
//! real name, artist and artwork instead of the file name and a blank square. Files are
//! only read, never changed. Covers are written once into the app cache (`covers/`),
//! named after the file's path, size and modification time, so a re-tagged file gets a
//! fresh cover and an unchanged one costs nothing on the next scan.

use std::path::{Path, PathBuf};

use lofty::picture::{MimeType, PictureType};
use lofty::prelude::*;

/// Covers larger than this are skipped (broken or absurd tags).
const MAX_COVER_BYTES: usize = 10 * 1024 * 1024;

#[derive(Default)]
pub struct Meta {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub duration: Option<f64>,
    /// Absolute path of the cached cover image.
    pub cover: Option<String>,
}

fn text(value: Option<std::borrow::Cow<'_, str>>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty() && v.len() <= 300)
}

/// Tags of one file; empty `Meta` for formats without tags or unreadable files.
pub fn read(path: &Path, size: u64, modified: u64, covers: Option<&Path>) -> Meta {
    let Ok(file) = lofty::read_from_path(path) else {
        return Meta::default();
    };

    let seconds = file.properties().duration().as_secs_f64();
    let mut meta = Meta {
        duration: (seconds > 0.0).then_some(seconds),
        ..Meta::default()
    };

    let Some(tag) = file.primary_tag().or_else(|| file.first_tag()) else {
        return meta;
    };
    meta.title = text(tag.title());
    meta.artist = text(tag.artist());
    meta.album = text(tag.album());

    if let Some(dir) = covers {
        let pictures = tag.pictures();
        let picture = pictures
            .iter()
            .find(|p| p.pic_type() == PictureType::CoverFront)
            .or_else(|| pictures.first());
        if let Some(picture) = picture.filter(|p| !p.data().is_empty() && p.data().len() <= MAX_COVER_BYTES) {
            let ext = match picture.mime_type() {
                Some(MimeType::Png) => "png",
                Some(MimeType::Gif) => "gif",
                Some(MimeType::Bmp) => "bmp",
                Some(MimeType::Tiff) => "tiff",
                _ => "jpg",
            };
            let target = cover_path(dir, path, size, modified, ext);
            let ok = target.is_file() || {
                let _ = std::fs::create_dir_all(dir);
                std::fs::write(&target, picture.data()).is_ok()
            };
            if ok {
                meta.cover = Some(target.to_string_lossy().to_string());
            }
        }
    }

    meta
}

/// `covers/<fnv-1a of path|size|mtime>.<ext>`
fn cover_path(dir: &Path, file: &Path, size: u64, modified: u64, ext: &str) -> PathBuf {
    let key = format!("{}|{size}|{modified}", file.to_string_lossy().to_lowercase());
    let mut hash: u64 = 1469598103934665603;
    for byte in key.bytes() {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(1099511628211);
    }
    dir.join(format!("{hash:016x}.{ext}"))
}

#[cfg(test)]
mod tests {
    use super::read;
    use std::path::Path;

    /// Runs against a real tagged file when FREQUENCY_TAGTEST_FILE points at one
    /// (title/artist/album + embedded front cover); skipped otherwise.
    #[test]
    fn reads_tags_and_caches_the_cover() {
        let Some(file) = std::env::var_os("FREQUENCY_TAGTEST_FILE") else { return };
        let file = Path::new(&file);
        let covers = std::env::temp_dir().join("frequency-covers-test");
        let _ = std::fs::remove_dir_all(&covers);

        let meta = read(file, 1, 1, Some(&covers));
        assert_eq!(meta.title.as_deref(), Some("Mystery (Radio Edit)"));
        assert_eq!(meta.artist.as_deref(), Some("JustinBeats"));
        assert_eq!(meta.album.as_deref(), Some("Synthwave Nights"));
        assert!(meta.duration.unwrap_or(0.0) > 10.0);
        let cover = meta.cover.expect("cover cached");
        assert!(std::fs::metadata(&cover).map(|m| m.len() > 100).unwrap_or(false));

        // Unchanged file → same cached cover, no rewrite.
        assert_eq!(read(file, 1, 1, Some(&covers)).cover.as_deref(), Some(cover.as_str()));
        // Without a covers folder: tags only, no cover.
        assert!(read(file, 1, 1, None).cover.is_none());
    }

    #[test]
    fn untagged_or_unreadable_files_give_empty_meta() {
        let meta = read(Path::new("does-not-exist.mp3"), 0, 0, None);
        assert!(meta.title.is_none() && meta.cover.is_none() && meta.duration.is_none());
    }
}
