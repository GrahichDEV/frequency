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

/// Video extensions that get a frame as their picture when they carry no cover.
const VIDEO_EXT: &[&str] = &["mp4", "mkv", "webm", "mov", "avi", "m4v", "ts", "flv"];

/// Tags of one file, plus — for a video without an embedded cover, when `ffmpeg` is
/// available — a frame from the video as its picture. Empty `Meta` for unreadable files.
pub fn read(
    path: &Path,
    size: u64,
    modified: u64,
    covers: Option<&Path>,
    ffmpeg: Option<&Path>,
) -> Meta {
    let mut meta = read_tags(path, size, modified, covers);
    if meta.cover.is_none() && is_video(path) {
        if let (Some(dir), Some(ffmpeg)) = (covers, ffmpeg) {
            if meta.duration.is_none() {
                meta.duration = probe_seconds(ffmpeg, path);
            }
            meta.cover = video_frame(ffmpeg, path, size, modified, dir, meta.duration);
        }
    }
    meta
}

fn is_video(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| VIDEO_EXT.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// A 480-px-wide JPEG of one frame, cached like embedded covers. The spot is between 15 %
/// and 45 % of the video — past intros and black openings — picked per file but stable,
/// so the same file always gets the same picture.
fn video_frame(
    ffmpeg: &Path,
    file: &Path,
    size: u64,
    modified: u64,
    dir: &Path,
    duration: Option<f64>,
) -> Option<String> {
    let target = cover_path(dir, file, size, modified, "frame.jpg");
    if target.is_file() {
        return Some(target.to_string_lossy().to_string());
    }
    let _ = std::fs::create_dir_all(dir);

    let spread = (fnv(&file.to_string_lossy().to_lowercase()) % 1000) as f64 / 1000.0;
    let at = match duration {
        Some(d) if d > 4.0 => d * (0.15 + 0.30 * spread),
        _ => 1.0,
    };

    let status = crate::tooling::hidden_command(ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss"])
        .arg(format!("{at:.2}"))
        .arg("-i")
        .arg(file)
        .args(["-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "4", "-an"])
        .arg(&target)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .ok()?;

    let ok = status.success() && std::fs::metadata(&target).map(|m| m.len() > 0).unwrap_or(false);
    if ok {
        Some(target.to_string_lossy().to_string())
    } else {
        let _ = std::fs::remove_file(&target);
        None
    }
}

/// Duration via ffprobe (next to ffmpeg), for containers lofty can't read (MKV, WebM, …).
fn probe_seconds(ffmpeg: &Path, media: &Path) -> Option<f64> {
    let probe = ffmpeg.with_file_name(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
    let output = crate::tooling::hidden_command(probe)
        .args(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"])
        .arg(media)
        .output()
        .ok()?;
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|s| *s > 0.0)
}

/// Title, artist, album, duration and the embedded cover from the file's own tags.
fn read_tags(path: &Path, size: u64, modified: u64, covers: Option<&Path>) -> Meta {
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
    dir.join(format!("{:016x}.{ext}", fnv(&key)))
}

/// FNV-1a: a small stable hash for cache names (not for security).
fn fnv(text: &str) -> u64 {
    let mut hash: u64 = 1469598103934665603;
    for byte in text.bytes() {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(1099511628211);
    }
    hash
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

        let meta = read(file, 1, 1, Some(&covers), None);
        assert_eq!(meta.title.as_deref(), Some("Mystery (Radio Edit)"));
        assert_eq!(meta.artist.as_deref(), Some("JustinBeats"));
        assert_eq!(meta.album.as_deref(), Some("Synthwave Nights"));
        assert!(meta.duration.unwrap_or(0.0) > 10.0);
        let cover = meta.cover.expect("cover cached");
        assert!(std::fs::metadata(&cover).map(|m| m.len() > 100).unwrap_or(false));

        // Unchanged file → same cached cover, no rewrite.
        assert_eq!(read(file, 1, 1, Some(&covers), None).cover.as_deref(), Some(cover.as_str()));
        // Without a covers folder: tags only, no cover.
        assert!(read(file, 1, 1, None, None).cover.is_none());
    }

    #[test]
    fn untagged_or_unreadable_files_give_empty_meta() {
        let meta = read(Path::new("does-not-exist.mp3"), 0, 0, None, None);
        assert!(meta.title.is_none() && meta.cover.is_none() && meta.duration.is_none());
    }
}

#[cfg(test)]
mod frame_tests {
    use super::read;
    use std::path::Path;

    /// FREQUENCY_FRAMETEST_FILE: a video without an embedded cover (e.g. an MKV clip);
    /// needs ffmpeg/ffprobe on PATH. Skipped otherwise.
    #[test]
    fn videos_without_a_cover_get_a_frame() {
        let Some(file) = std::env::var_os("FREQUENCY_FRAMETEST_FILE") else { return };
        let Some(ffmpeg) = crate::tooling::find_ffmpeg() else { return };
        let file = Path::new(&file);
        let covers = std::env::temp_dir().join("frequency-frames-test");
        let _ = std::fs::remove_dir_all(&covers);

        let meta = read(file, 7, 7, Some(&covers), Some(&ffmpeg));
        let cover = meta.cover.expect("a frame was extracted");
        let bytes = std::fs::read(&cover).unwrap();
        assert!(bytes.len() > 1000 && bytes[0] == 0xFF && bytes[1] == 0xD8, "a JPEG");
        assert!(meta.duration.unwrap_or(0.0) > 15.0, "duration via ffprobe");

        // Cached: the second read reuses the file instead of running ffmpeg again.
        let before = std::fs::metadata(&cover).unwrap().modified().unwrap();
        let again = read(file, 7, 7, Some(&covers), Some(&ffmpeg)).cover.unwrap();
        assert_eq!(again, cover);
        assert_eq!(std::fs::metadata(&cover).unwrap().modified().unwrap(), before);

        // No ffmpeg → no frame, nothing breaks.
        assert!(read(file, 8, 8, Some(&covers), None).cover.is_none());
    }
}
