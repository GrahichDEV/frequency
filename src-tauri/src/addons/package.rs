//! Add-on packages: a `.zip` with `manifest.json` at the root.
//!
//! Extraction is defensive: every entry name is checked on its own (no absolute
//! paths, drive letters, `..`, symlinks, reserved Windows names), files are created
//! with `create_new` (a repeated name is an error, not an overwrite), and sizes are
//! capped while copying, not just by what the archive claims. A package is unpacked
//! into a staging folder next to the install folder and only renamed into place
//! once it is complete, so a failed install never leaves half an add-on behind.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use super::manifest::{self, Manifest};

/// Largest package file accepted.
pub const MAX_ZIP_BYTES: u64 = 200 * 1024 * 1024;
/// Most entries (files and folders) in a package.
pub const MAX_ENTRIES: usize = 2000;
/// Most bytes all files may unpack to (zip bombs).
pub const MAX_UNPACKED_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 256 * 1024;

const RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1",
    "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

fn open_archive(zip_path: &Path) -> Result<zip::ZipArchive<File>, String> {
    let file = File::open(zip_path).map_err(|e| format!("Could not open the add-on file: {e}"))?;
    let size = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    if size > MAX_ZIP_BYTES {
        return Err("This add-on file is larger than 200 MB, which Frequency doesn't accept.".into());
    }
    let archive = zip::ZipArchive::new(file).map_err(|_| "This file is not a valid add-on (.zip) package.".to_string())?;
    if archive.len() > MAX_ENTRIES {
        return Err(format!("This add-on has more than {MAX_ENTRIES} files, which Frequency doesn't accept."));
    }
    Ok(archive)
}

/// Checks one entry name and returns it as a relative path with `/` separators.
/// `None` means the entry must not be extracted (and the package is rejected).
pub fn sanitize_entry_name(raw: &str) -> Option<String> {
    let unified = raw.replace('\\', "/");
    let trimmed = unified.strip_suffix('/').unwrap_or(&unified);
    if !manifest::safe_relative_path(trimmed) {
        return None;
    }
    for part in trimmed.split('/') {
        if part.ends_with('.') || part.ends_with(' ') || part.chars().any(|c| c.is_control() || "<>\"|?*".contains(c)) {
            return None;
        }
        let stem = part.split('.').next().unwrap_or(part).to_ascii_uppercase();
        if RESERVED.contains(&stem.as_str()) {
            return None;
        }
    }
    Some(trimmed.to_string())
}

fn read_manifest_from(archive: &mut zip::ZipArchive<File>, app_version: &str) -> Result<Manifest, String> {
    let mut entry = archive
        .by_name("manifest.json")
        .map_err(|_| "This .zip is not an add-on: manifest.json is missing at its root.".to_string())?;
    if entry.size() > MAX_MANIFEST_BYTES {
        return Err("The add-on's manifest.json is too large.".into());
    }
    let mut bytes = Vec::new();
    entry
        .by_ref()
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Could not read the add-on's manifest: {e}"))?;
    drop(entry);
    let manifest = manifest::parse(&bytes, app_version)?;

    let program = manifest.entry_for_platform().ok_or_else(|| {
        format!("{} doesn't include a version for this PC ({}).", manifest.name, manifest::PLATFORM)
    })?;
    let program = program.replace('\\', "/");
    let found = archive
        .file_names()
        .any(|name| name.is_ok_and(|name| name.replace('\\', "/") == program));
    if !found {
        return Err(format!("The add-on's program “{program}” is missing from the package."));
    }
    Ok(manifest)
}

/// Reads and validates the manifest of a package without unpacking anything.
pub fn inspect(zip_path: &Path, app_version: &str) -> Result<Manifest, String> {
    let mut archive = open_archive(zip_path)?;
    read_manifest_from(&mut archive, app_version)
}

/// Unpacks every entry of `zip_path` into `dest`, which must not exist yet.
pub fn extract(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let mut archive = open_archive(zip_path)?;
    std::fs::create_dir(dest).map_err(|e| format!("Could not prepare the add-on folder: {e}"))?;
    let mut budget = MAX_UNPACKED_BYTES;

    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|e| format!("The add-on package is damaged: {e}"))?;
        let raw = entry
            .name()
            .map_err(|_| "The add-on package has a file name that isn't valid text.".to_string())?
            .to_string();
        if entry.is_symlink() {
            return Err(format!("The add-on package contains a link (“{raw}”), which isn't allowed."));
        }
        let relative = sanitize_entry_name(&raw)
            .ok_or_else(|| format!("The add-on package contains an unsafe file name (“{raw}”)."))?;
        // Second opinion from the zip library itself.
        if entry.enclosed_name().is_none() {
            return Err(format!("The add-on package contains an unsafe file name (“{raw}”)."));
        }
        let target = relative.split('/').fold(dest.to_path_buf(), |path, part| path.join(part));

        if entry.is_dir() {
            std::fs::create_dir_all(&target).map_err(|e| format!("Could not unpack the add-on: {e}"))?;
            continue;
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("Could not unpack the add-on: {e}"))?;
        }
        let mut out = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| format!("Could not unpack “{relative}” (repeated or invalid name?): {e}"))?;
        let copied = std::io::copy(&mut entry.by_ref().take(budget + 1), &mut out)
            .map_err(|e| format!("Could not unpack “{relative}”: {e}"))?;
        if copied > budget {
            return Err("The add-on unpacks to more than 1 GB, which Frequency doesn't accept.".into());
        }
        budget -= copied;
        out.flush().map_err(|e| format!("Could not unpack “{relative}”: {e}"))?;
    }
    Ok(())
}

fn random_suffix() -> String {
    let mut bytes = [0u8; 6];
    let _ = getrandom::fill(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Unpacks a package into `<addons_dir>/<id>`, replacing an older install.
/// The caller stops a running copy first (Windows can't move a running program).
pub fn install(zip_path: &Path, addons_dir: &Path, app_version: &str, expected_id: Option<&str>) -> Result<Manifest, String> {
    let manifest = inspect(zip_path, app_version)?;
    if let Some(expected) = expected_id {
        if expected != manifest.id {
            return Err("The add-on file changed since you opened it. Choose it again.".into());
        }
    }
    std::fs::create_dir_all(addons_dir).map_err(|e| format!("Could not create the add-ons folder: {e}"))?;

    let staging = addons_dir.join(format!(".staging-{}-{}", manifest.id, random_suffix()));
    if let Err(error) = extract(zip_path, &staging) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(error);
    }
    // The unpacked manifest is the one that runs: read it again from disk.
    let unpacked = std::fs::read(staging.join("manifest.json"))
        .map_err(|e| format!("Could not read the unpacked manifest: {e}"))
        .and_then(|bytes| manifest::parse(&bytes, app_version));
    let unpacked = match unpacked {
        Ok(found) if found == manifest => found,
        Ok(_) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err("The add-on package is inconsistent (two different manifests).".into());
        }
        Err(error) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(error);
        }
    };

    let target = addons_dir.join(&unpacked.id);
    let backup = addons_dir.join(format!(".old-{}-{}", unpacked.id, random_suffix()));
    let had_old = target.exists();
    if had_old {
        if let Err(error) = std::fs::rename(&target, &backup) {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(format!("Could not replace the installed version (is it still running?): {error}"));
        }
    }
    if let Err(error) = std::fs::rename(&staging, &target) {
        if had_old {
            let _ = std::fs::rename(&backup, &target);
        }
        let _ = std::fs::remove_dir_all(&staging);
        return Err(format!("Could not install the add-on: {error}"));
    }
    if had_old {
        let _ = std::fs::remove_dir_all(&backup);
    }
    Ok(unpacked)
}

/// Removes staging and backup folders a crash may have left behind.
pub fn clean_leftovers(addons_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(addons_dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(".staging-") || name.starts_with(".old-") {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Installed add-on folders (`<addons_dir>/<id>` with a manifest).
pub fn installed_dirs(addons_dir: &Path) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(addons_dir) else { return out };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if manifest::valid_id(&name) && path.join("manifest.json").is_file() {
            out.push((name, path));
        }
    }
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use zip::write::SimpleFileOptions;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("frequency-addon-test-{tag}-{}", random_suffix()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const MANIFEST: &str = r#"{ "manifest": 1, "id": "hello", "name": "Hello", "version": "1.0.0",
        "api": 1, "entry": { "windows-x86_64": "bin/hello.exe", "linux-x86_64": "bin/hello.exe",
        "macos-aarch64": "bin/hello.exe", "macos-x86_64": "bin/hello.exe", "windows-aarch64": "bin/hello.exe",
        "linux-aarch64": "bin/hello.exe" } }"#;

    fn make_zip(dir: &Path, name: &str, files: &[(&str, &[u8])]) -> PathBuf {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (path, data) in files {
            writer.start_file(*path, options).unwrap();
            writer.write_all(data).unwrap();
        }
        let bytes = writer.finish().unwrap().into_inner();
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn sanitizes_entry_names() {
        assert_eq!(sanitize_entry_name("bin/hello.exe").as_deref(), Some("bin/hello.exe"));
        assert_eq!(sanitize_entry_name("bin\\hello.exe").as_deref(), Some("bin/hello.exe"));
        assert_eq!(sanitize_entry_name("bin/").as_deref(), Some("bin"));
        assert!(sanitize_entry_name("../evil.exe").is_none());
        assert!(sanitize_entry_name("bin/../../evil.exe").is_none());
        assert!(sanitize_entry_name("/etc/passwd").is_none());
        assert!(sanitize_entry_name("C:/Windows/evil.exe").is_none());
        assert!(sanitize_entry_name("\\\\server\\share\\x").is_none());
        assert!(sanitize_entry_name("con.txt").is_none());
        assert!(sanitize_entry_name("trailing. ").is_none());
    }

    #[test]
    fn installs_a_good_package_and_replaces_it() {
        let dir = temp_dir("good");
        let zip = make_zip(&dir, "a.zip", &[("manifest.json", MANIFEST.as_bytes()), ("bin/hello.exe", b"MZ")]);
        let addons = dir.join("addons");
        let manifest = install(&zip, &addons, "0.4.0", Some("hello")).unwrap();
        assert_eq!(manifest.id, "hello");
        assert!(addons.join("hello/bin/hello.exe").is_file());

        // An update replaces the folder and leaves nothing else behind.
        std::fs::write(addons.join("hello/stale.txt"), b"old").unwrap();
        install(&zip, &addons, "0.4.0", None).unwrap();
        assert!(!addons.join("hello/stale.txt").exists());
        let names: Vec<_> = std::fs::read_dir(&addons).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(names.len(), 1);
        assert_eq!(installed_dirs(&addons).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_zip_slip() {
        let dir = temp_dir("slip");
        let zip = make_zip(
            &dir,
            "slip.zip",
            &[("manifest.json", MANIFEST.as_bytes()), ("bin/hello.exe", b"MZ"), ("../escaped.txt", b"gotcha")],
        );
        let addons = dir.join("addons");
        let error = install(&zip, &addons, "0.4.0", None).unwrap_err();
        assert!(error.contains("unsafe file name"), "{error}");
        assert!(!dir.join("escaped.txt").exists());
        assert!(!addons.join("hello").exists());
        // The staging folder was cleaned up as well.
        assert_eq!(std::fs::read_dir(&addons).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_absolute_and_symlink_entries() {
        let dir = temp_dir("abs");
        let zip = make_zip(&dir, "abs.zip", &[("manifest.json", MANIFEST.as_bytes()), ("bin/hello.exe", b"MZ"), ("/abs.txt", b"x")]);
        assert!(install(&zip, &dir.join("addons"), "0.4.0", None).is_err());

        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        writer.start_file("manifest.json", options).unwrap();
        writer.write_all(MANIFEST.as_bytes()).unwrap();
        writer.start_file("bin/hello.exe", options).unwrap();
        writer.write_all(b"MZ").unwrap();
        writer.add_symlink("bin/link", "../../outside", options).unwrap();
        let path = dir.join("link.zip");
        std::fs::write(&path, writer.finish().unwrap().into_inner()).unwrap();
        let error = install(&path, &dir.join("addons2"), "0.4.0", None).unwrap_err();
        assert!(error.contains("link"), "{error}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_packages_without_manifest_or_program() {
        let dir = temp_dir("missing");
        let no_manifest = make_zip(&dir, "a.zip", &[("bin/hello.exe", b"MZ")]);
        assert!(inspect(&no_manifest, "0.4.0").unwrap_err().contains("manifest.json"));
        let no_program = make_zip(&dir, "b.zip", &[("manifest.json", MANIFEST.as_bytes())]);
        assert!(inspect(&no_program, "0.4.0").unwrap_err().contains("missing"));
        let nested = make_zip(&dir, "c.zip", &[("hello/manifest.json", MANIFEST.as_bytes())]);
        assert!(inspect(&nested, "0.4.0").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_changed_package_and_duplicates() {
        let dir = temp_dir("dup");
        let zip = make_zip(&dir, "a.zip", &[("manifest.json", MANIFEST.as_bytes()), ("bin/hello.exe", b"MZ")]);
        assert!(install(&zip, &dir.join("addons"), "0.4.0", Some("other")).is_err());
        // Same file under two spellings: create_new refuses the second.
        let dup = make_zip(
            &dir,
            "dup.zip",
            &[("manifest.json", MANIFEST.as_bytes()), ("bin/hello.exe", b"MZ"), ("bin\\hello.exe", b"XX")],
        );
        assert!(install(&dup, &dir.join("addons3"), "0.4.0", None).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// For add-on authors: runs Frequency's own install checks on a package, without
    /// installing it anywhere (it is unpacked into a temporary folder and deleted).
    ///
    /// `FREQUENCY_CHECK_ADDON=C:\path\my-addon-1.0.0.zip cargo test --lib check_addon_package -- --ignored --nocapture`
    #[test]
    #[ignore = "needs FREQUENCY_CHECK_ADDON=<path to a .zip>"]
    fn check_addon_package() {
        let path = std::env::var("FREQUENCY_CHECK_ADDON").expect("set FREQUENCY_CHECK_ADDON to the .zip to check");
        let version = env!("CARGO_PKG_VERSION");
        let manifest = inspect(Path::new(&path), version).unwrap_or_else(|error| panic!("REFUSED: {error}"));
        let dir = temp_dir("check");
        let result = extract(Path::new(&path), &dir.join("unpacked"));
        let _ = std::fs::remove_dir_all(&dir);
        if let Err(error) = result {
            panic!("REFUSED: {error}");
        }
        println!(
            "OK: {} {} (id {}) would install on Frequency {version}, {}. Warnings: {:?}",
            manifest.name,
            manifest.version,
            manifest.id,
            manifest::PLATFORM,
            manifest.warnings
        );
    }
}
