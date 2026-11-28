//! Folder sources: the app can index media that already lives on disk
//! (including SMB shares mounted as `\\server\share`) instead of only
//! knowing about downloads.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Extensions we treat as media when scanning a folder.
const VIDEO_EXT: &[&str] = &["mp4", "mkv", "webm", "mov", "avi", "m4v", "ts", "flv"];
const AUDIO_EXT: &[&str] = &["mp3", "m4a", "flac", "wav", "ogg", "opus", "aac", "wma"];

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScannedFile {
    pub path: String,
    pub title: String,
    pub mode: String,
    pub size: u64,
    /// Folder this came from, used to group entries per source.
    pub source: String,
    /// First sub-folder below the source root, shown as a category.
    pub category: Option<String>,
    /// From the file's own tags (ID3, MP4 atoms, …), when it has them.
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    /// Seconds.
    #[serde(default)]
    pub duration: Option<f64>,
    /// Absolute path of the embedded cover, cached in the app cache (`covers/`).
    #[serde(default)]
    pub cover: Option<String>,
    /// Modification time (unix seconds) when the tags were read: with `size` it tells a
    /// rescan whether the file changed, so unchanged files aren't opened again.
    #[serde(default)]
    pub modified: Option<u64>,
}

/// What earlier scans learned, by lower-cased path (see `ScannedFile::modified`).
pub type Known = std::collections::HashMap<String, ScannedFile>;

pub fn classify(path: &Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())?;
    if VIDEO_EXT.contains(&ext.as_str()) {
        Some("mp4")
    } else if AUDIO_EXT.contains(&ext.as_str()) {
        Some("mp3")
    } else {
        None
    }
}

/// Walks `root` (a few levels deep) and collects playable files. With `covers`, each
/// file's tags are read (title, artist, album, duration) and embedded covers are cached
/// in that folder; without it only names and sizes are collected (fast counting).
pub fn scan(root: &Path, max_depth: usize, covers: Option<&Path>, known: &Known) -> Vec<ScannedFile> {
    let mut found = Vec::new();
    // ffmpeg turns videos without a cover into a frame picture (media_meta.rs); found once.
    let ffmpeg = covers.and_then(|_| crate::tooling::find_ffmpeg());
    walk(root, root, 0, max_depth, None, covers, ffmpeg.as_deref(), known, &mut found);
    found.sort_by(|left, right| left.path.to_lowercase().cmp(&right.path.to_lowercase()));
    found
}

fn walk(
    root: &Path,
    dir: &Path,
    depth: usize,
    max_depth: usize,
    category: Option<&str>,
    covers: Option<&Path>,
    ffmpeg: Option<&Path>,
    known: &Known,
    out: &mut Vec<ScannedFile>,
) {
    if depth > max_depth || out.len() >= 5000 {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let meta = match entry.metadata() {
            Ok(meta) => meta,
            Err(_) => continue,
        };

        if meta.is_dir() {
            // Skip our own sidecar folders.
            let name = path.file_name().and_then(|value| value.to_str()).unwrap_or("");
            if name.eq_ignore_ascii_case("artists") {
                continue;
            }
            let next_category: Option<String> = category.map(|value| value.to_string()).or_else(|| {
                path.strip_prefix(root)
                    .ok()
                    .and_then(|relative| relative.components().next())
                    .map(|component| component.as_os_str().to_string_lossy().to_string())
            });
            walk(root, &path, depth + 1, max_depth, next_category.as_deref(), covers, ffmpeg, known, out);
            continue;
        }

        if let Some(mode) = classify(&path) {
            let file_title = path
                .file_stem()
                .and_then(|value| value.to_str())
                .map(crate::commands::clean_title)
                .as_deref()
                .unwrap_or("Untitled")
                .to_string();
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let path_text = path.to_string_lossy().to_string();
            // Unchanged since the last scan (same size and time, cover still cached):
            // reuse what we read then instead of opening the file again.
            let previous = known.get(&path_text.to_lowercase()).filter(|prev| {
                prev.size == meta.len()
                    && prev.modified == Some(modified)
                    && prev.cover.as_deref().map_or(true, |c| Path::new(c).is_file())
            });
            let tags = match (covers, previous) {
                (Some(_), Some(prev)) => crate::media_meta::Meta {
                    title: prev.title.clone().into(),
                    artist: prev.artist.clone(),
                    album: prev.album.clone(),
                    duration: prev.duration,
                    cover: prev.cover.clone(),
                },
                (Some(dir), None) => crate::media_meta::read(&path, meta.len(), modified, Some(dir), ffmpeg),
                (None, _) => crate::media_meta::Meta::default(),
            };
            out.push(ScannedFile {
                path: path.to_string_lossy().to_string(),
                // The tag's title beats the file name ("01 - track.mp3").
                title: tags.title.unwrap_or(file_title),
                mode: mode.to_string(),
                size: meta.len(),
                source: root.to_string_lossy().to_string(),
                category: category.map(|value| value.to_string()),
                artist: tags.artist,
                album: tags.album,
                duration: tags.duration,
                cover: tags.cover,
                modified: covers.map(|_| modified),
            });
        }
    }
}

/// Quick existence check so the UI can flag a source that went away.
/// One index file per source, named after a hash of its path.
pub fn index_path(dir: &Path, source: &str) -> PathBuf {
    let mut hash: u64 = 1469598103934665603;
    for byte in source.to_lowercase().bytes() {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(1099511628211);
    }
    dir.join(format!("{hash:016x}.json"))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceIndex {
    pub version: u32,
    pub source: String,
    pub scanned_at: u64,
    pub items: Vec<ScannedFile>,
}

pub fn is_available(path: &Path) -> bool {
    path.is_dir()
}



#[cfg(test)]
mod tests {
    use super::{scan, Known};

    /// Needs FREQUENCY_TAGTEST_FILE (a tagged audio file); skipped otherwise.
    #[test]
    fn rescans_reuse_tags_of_unchanged_files() {
        let Some(src) = std::env::var_os("FREQUENCY_TAGTEST_FILE") else { return };
        let src = std::path::PathBuf::from(src);
        let root = std::env::temp_dir().join("frequency-scan-test");
        let covers = root.join(".covers");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::copy(&src, root.join(src.file_name().unwrap())).unwrap();

        let first = scan(&root, 2, Some(&covers), &Known::new());
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].artist.as_deref(), Some("JustinBeats"));
        assert!(first[0].modified.is_some() && first[0].cover.is_some());

        // Pretend the last scan stored something else: an unchanged file must not be
        // re-read, so the stored value comes back.
        let mut known: Known = first.iter().map(|f| (f.path.to_lowercase(), f.clone())).collect();
        known.values_mut().for_each(|f| f.artist = Some("from the index".into()));
        let second = scan(&root, 2, Some(&covers), &known);
        assert_eq!(second[0].artist.as_deref(), Some("from the index"));

        // A changed file (different size) is read again.
        known.values_mut().for_each(|f| f.size += 1);
        let third = scan(&root, 2, Some(&covers), &known);
        assert_eq!(third[0].artist.as_deref(), Some("JustinBeats"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
