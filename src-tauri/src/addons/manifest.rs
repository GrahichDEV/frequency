//! `manifest.json` of an add-on: parsing and strict validation.
//!
//! Anything that does not pass is rejected with a sentence the Settings page can
//! show as is. Unknown capabilities are the one soft case: they are dropped and
//! reported as warnings, so an add-on written for a newer Frequency still installs
//! with the parts this version understands.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Manifest format versions this build reads.
pub const MANIFEST_VERSION: u64 = 1;
/// Add-on protocol versions this build speaks (see docs/addons.md).
pub const API_VERSIONS: &[u64] = &[1];
/// Capabilities this build knows. Others are ignored with a warning.
pub const KNOWN_CAPABILITIES: &[&str] = &["example", "link-player", "remote-access"];
/// The `entry` key for the platform this build runs on.
pub const PLATFORM: &str = if cfg!(all(windows, target_arch = "x86_64")) {
    "windows-x86_64"
} else if cfg!(all(windows, target_arch = "aarch64")) {
    "windows-aarch64"
} else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    "macos-aarch64"
} else if cfg!(target_os = "macos") {
    "macos-x86_64"
} else if cfg!(target_arch = "aarch64") {
    "linux-aarch64"
} else {
    "linux-x86_64"
};

const MAX_SETTINGS: usize = 50;
const MAX_TEXT: usize = 2000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingOption {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingSpec {
    pub key: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default)]
    pub default: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<SettingOption>,
}

/// The raw file as written by the add-on author.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawManifest {
    manifest: Option<u64>,
    id: Option<String>,
    name: Option<String>,
    version: Option<String>,
    author: Option<String>,
    description: Option<String>,
    homepage: Option<String>,
    min_frequency: Option<String>,
    api: Option<u64>,
    entry: Option<BTreeMap<String, String>>,
    #[serde(default)]
    capabilities: Vec<String>,
    #[serde(default)]
    settings: Vec<SettingSpec>,
}

/// A validated manifest, as the rest of the app sees it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub description: String,
    pub homepage: Option<String>,
    pub min_frequency: Option<String>,
    pub api: u64,
    pub entry: BTreeMap<String, String>,
    /// Known capabilities only.
    pub capabilities: Vec<String>,
    pub settings: Vec<SettingSpec>,
    /// Non-fatal findings (unknown capabilities), shown in Settings.
    pub warnings: Vec<String>,
}

impl Manifest {
    /// The program to start on this platform, relative to the install folder.
    pub fn entry_for_platform(&self) -> Option<&str> {
        self.entry.get(PLATFORM).map(String::as_str)
    }

    /// Defaults from the schema, overlaid with stored values that still fit it.
    pub fn effective_settings(&self, stored: Option<&serde_json::Map<String, Value>>) -> serde_json::Map<String, Value> {
        let mut out = serde_json::Map::new();
        for spec in &self.settings {
            let value = stored
                .and_then(|map| map.get(&spec.key))
                .filter(|value| fits(spec, value))
                .cloned()
                .unwrap_or_else(|| spec.default.clone());
            out.insert(spec.key.clone(), value);
        }
        out
    }

    /// Checks new values from the UI against the schema; unknown keys are an error.
    pub fn check_settings(&self, values: &serde_json::Map<String, Value>) -> Result<serde_json::Map<String, Value>, String> {
        for (key, value) in values {
            let spec = self
                .settings
                .iter()
                .find(|spec| &spec.key == key)
                .ok_or_else(|| format!("{} has no setting called “{key}”.", self.name))?;
            if !fits(spec, value) {
                return Err(format!("“{}” doesn't accept that value.", spec.label));
            }
        }
        Ok(self.effective_settings(Some(values)))
    }
}

fn fits(spec: &SettingSpec, value: &Value) -> bool {
    match spec.kind.as_str() {
        "string" => value.as_str().is_some_and(|text| text.len() <= MAX_TEXT),
        "bool" => value.is_boolean(),
        "choice" => value
            .as_str()
            .is_some_and(|text| spec.options.iter().any(|option| option.value == text)),
        _ => false,
    }
}

pub fn valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (3..=40).contains(&bytes.len())
        && matches!(bytes[0], b'a'..=b'z' | b'0'..=b'9')
        && bytes.iter().all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// A path inside the package: relative, forward or back slashes, no `..`, no drive.
pub fn safe_relative_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 260 || path.contains(':') || path.contains('\0') {
        return false;
    }
    if path.starts_with('/') || path.starts_with('\\') {
        return false;
    }
    path.split(['/', '\\'])
        .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn valid_setting_key(key: &str) -> bool {
    (1..=40).contains(&key.len())
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

fn text(field: Option<String>, name: &str, max: usize, required: bool) -> Result<String, String> {
    let value = field.map(|value| value.trim().to_string()).unwrap_or_default();
    if required && value.is_empty() {
        return Err(format!("The add-on's manifest has no “{name}”."));
    }
    if value.chars().count() > max || value.chars().any(|c| c.is_control()) {
        return Err(format!("The add-on's “{name}” is too long or contains control characters."));
    }
    Ok(value)
}

/// Parses and validates `manifest.json`. `app_version` is this Frequency's version.
pub fn parse(bytes: &[u8], app_version: &str) -> Result<Manifest, String> {
    let raw: RawManifest = serde_json::from_slice(bytes)
        .map_err(|e| format!("The add-on's manifest.json is not valid: {e}"))?;

    match raw.manifest {
        Some(MANIFEST_VERSION) => {}
        Some(other) => {
            return Err(format!(
                "This add-on uses manifest format {other}; this Frequency reads format {MANIFEST_VERSION}. Update Frequency or ask for a compatible build."
            ))
        }
        None => return Err("The add-on's manifest has no “manifest” version.".into()),
    }

    let id = raw.id.unwrap_or_default();
    if !valid_id(&id) {
        return Err(format!(
            "“{id}” is not a valid add-on id (3–40 characters: lowercase letters, digits and dashes)."
        ));
    }
    let name = text(raw.name, "name", 60, true)?;
    let version_text = text(raw.version, "version", 64, true)?;
    let version = semver::Version::parse(&version_text)
        .map_err(|_| format!("“{version_text}” is not a version like 1.0.0."))?;
    let author = text(raw.author, "author", 80, false)?;
    let description = text(raw.description, "description", 400, false)?;

    let homepage = match raw.homepage.map(|url| url.trim().to_string()).filter(|url| !url.is_empty()) {
        Some(url) => {
            let ok = (url.starts_with("https://") || url.starts_with("http://"))
                && url.len() <= 300
                && !url.chars().any(|c| c.is_whitespace() || c.is_control());
            if !ok {
                return Err("The add-on's homepage must be an http(s) link.".into());
            }
            Some(url)
        }
        None => None,
    };

    let min_frequency = match raw.min_frequency.map(|text| text.trim().to_string()).filter(|t| !t.is_empty()) {
        Some(min) => {
            let wanted = semver::Version::parse(&min)
                .map_err(|_| format!("“{min}” in minFrequency is not a version like 0.5.0."))?;
            let current = semver::Version::parse(app_version).unwrap_or_else(|_| semver::Version::new(0, 0, 0));
            // Compare without pre-release tags: a 0.5.0-beta build may run 0.5.0 add-ons.
            let current = semver::Version::new(current.major, current.minor, current.patch);
            if current < wanted {
                return Err(format!(
                    "{name} needs Frequency {min} or newer (this is {app_version}). Update Frequency first."
                ));
            }
            Some(min)
        }
        None => None,
    };

    let api = raw.api.ok_or("The add-on's manifest has no “api” version.")?;
    if !API_VERSIONS.contains(&api) {
        return Err(format!(
            "{name} speaks add-on protocol {api}; this Frequency speaks {}. Look for a matching version of the add-on or of Frequency.",
            API_VERSIONS.iter().map(u64::to_string).collect::<Vec<_>>().join(", ")
        ));
    }

    let entry = raw.entry.unwrap_or_default();
    if entry.is_empty() {
        return Err("The add-on's manifest has no “entry” program.".into());
    }
    for (platform, path) in &entry {
        if platform.len() > 40 || !safe_relative_path(path) {
            return Err(format!("The add-on's entry for {platform} is not a safe relative path."));
        }
    }

    let mut capabilities = Vec::new();
    let mut warnings = Vec::new();
    for capability in raw.capabilities {
        if KNOWN_CAPABILITIES.contains(&capability.as_str()) {
            if !capabilities.contains(&capability) {
                capabilities.push(capability);
            }
        } else {
            let shown: String = capability.chars().filter(|c| !c.is_control()).take(40).collect();
            warnings.push(format!(
                "Asks for “{shown}”, which this version of Frequency doesn't know. That part is ignored."
            ));
        }
    }

    if raw.settings.len() > MAX_SETTINGS {
        return Err(format!("The add-on declares more than {MAX_SETTINGS} settings."));
    }
    let mut keys = HashSet::new();
    let mut settings = Vec::with_capacity(raw.settings.len());
    for mut spec in raw.settings {
        if !valid_setting_key(&spec.key) || !keys.insert(spec.key.clone()) {
            return Err(format!("The add-on's setting key “{}” is invalid or used twice.", spec.key));
        }
        spec.label = text(Some(spec.label), "label", 80, true)?;
        spec.hint = match spec.hint {
            Some(hint) => Some(text(Some(hint), "hint", 200, false)?).filter(|hint| !hint.is_empty()),
            None => None,
        };
        match spec.kind.as_str() {
            "string" => {
                if spec.default.is_null() {
                    spec.default = Value::String(String::new());
                }
                spec.options.clear();
            }
            "bool" => {
                if spec.default.is_null() {
                    spec.default = Value::Bool(false);
                }
                spec.options.clear();
            }
            "choice" => {
                if spec.options.is_empty() || spec.options.len() > 50 {
                    return Err(format!("The choice “{}” needs between 1 and 50 options.", spec.label));
                }
                let mut seen = HashSet::new();
                for option in &mut spec.options {
                    if option.value.is_empty() || option.value.len() > 100 || !seen.insert(option.value.clone()) {
                        return Err(format!("The choice “{}” has an empty or repeated option.", spec.label));
                    }
                    option.label = text(Some(option.label.clone()), "option label", 80, true)?;
                }
                if spec.default.is_null() {
                    spec.default = Value::String(spec.options[0].value.clone());
                }
            }
            other => {
                return Err(format!(
                    "The setting “{}” has the unknown type “{other}” (use string, bool or choice).",
                    spec.label
                ))
            }
        }
        if !fits(&spec, &spec.default) {
            return Err(format!("The default of “{}” doesn't match its type.", spec.label));
        }
        settings.push(spec);
    }

    Ok(Manifest {
        id,
        name,
        version: version.to_string(),
        author,
        description,
        homepage,
        min_frequency,
        api,
        entry,
        capabilities,
        settings,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base() -> Value {
        json!({
            "manifest": 1,
            "id": "hello",
            "name": "Hello",
            "version": "1.0.0",
            "author": "Someone",
            "description": "Says hello.",
            "homepage": "https://example.org/hello",
            "minFrequency": "0.4.0",
            "api": 1,
            "entry": { "windows-x86_64": "hello.exe" },
            "capabilities": ["example"],
            "settings": [
                { "key": "greeting", "type": "string", "label": "Greeting", "default": "Hello" },
                { "key": "shout", "type": "bool", "label": "Shout" },
                { "key": "ending", "type": "choice", "label": "Ending", "default": "!",
                  "options": [ { "value": ".", "label": "Period" }, { "value": "!", "label": "Exclamation" } ] }
            ]
        })
    }

    fn parse_value(value: &Value) -> Result<Manifest, String> {
        parse(value.to_string().as_bytes(), "0.4.0")
    }

    fn with(key: &str, value: Value) -> Result<Manifest, String> {
        let mut manifest = base();
        manifest[key] = value;
        parse_value(&manifest)
    }

    #[test]
    fn accepts_a_good_manifest() {
        let manifest = parse_value(&base()).unwrap();
        assert_eq!(manifest.id, "hello");
        assert_eq!(manifest.capabilities, vec!["example"]);
        assert!(manifest.warnings.is_empty());
        assert_eq!(manifest.settings[1].default, json!(false));
        assert_eq!(manifest.entry.get("windows-x86_64").map(String::as_str), Some("hello.exe"));
    }

    #[test]
    fn checks_ids() {
        assert!(valid_id("hello"));
        assert!(valid_id("a-b-c-1"));
        assert!(!valid_id("ab"));
        assert!(!valid_id("-hello"));
        assert!(!valid_id("Hello"));
        assert!(!valid_id("hel_lo"));
        assert!(!valid_id("../x"));
        assert!(!valid_id(&"a".repeat(41)));
        assert!(with("id", json!("Bad Id")).is_err());
    }

    #[test]
    fn checks_versions() {
        assert!(with("version", json!("1.0")).is_err());
        assert!(with("version", json!("1.2.3-beta.1")).is_ok());
        assert!(with("minFrequency", json!("9.0.0")).unwrap_err().contains("needs Frequency"));
        assert!(with("minFrequency", json!("0.4.0")).is_ok());
        assert!(with("manifest", json!(2)).is_err());
        assert!(with("api", json!(99)).is_err());
    }

    #[test]
    fn rejects_unsafe_entries() {
        assert!(with("entry", json!({ "windows-x86_64": "../evil.exe" })).is_err());
        assert!(with("entry", json!({ "windows-x86_64": "C:\\Windows\\evil.exe" })).is_err());
        assert!(with("entry", json!({ "windows-x86_64": "/abs/evil" })).is_err());
        assert!(with("entry", json!({ "windows-x86_64": "bin\\..\\..\\evil.exe" })).is_err());
        assert!(with("entry", json!({})).is_err());
        assert!(with("entry", json!({ "windows-x86_64": "bin/hello.exe" })).is_ok());
    }

    #[test]
    fn ignores_unknown_capabilities_with_a_warning() {
        let manifest = with("capabilities", json!(["example", "teleport", "example"])).unwrap();
        assert_eq!(manifest.capabilities, vec!["example"]);
        assert_eq!(manifest.warnings.len(), 1);
        assert!(manifest.warnings[0].contains("teleport"));
    }

    #[test]
    fn validates_settings_schema_and_values() {
        assert!(with("settings", json!([{ "key": "x", "type": "number", "label": "X" }])).is_err());
        assert!(with("settings", json!([{ "key": "x", "type": "bool", "label": "X", "default": "yes" }])).is_err());
        assert!(with("settings", json!([{ "key": "x", "type": "choice", "label": "X", "options": [] }])).is_err());
        assert!(with(
            "settings",
            json!([{ "key": "x", "type": "string", "label": "X" }, { "key": "x", "type": "string", "label": "Y" }])
        )
        .is_err());
        assert!(with("homepage", json!("javascript:alert(1)")).is_err());

        let manifest = parse_value(&base()).unwrap();
        let defaults = manifest.effective_settings(None);
        assert_eq!(defaults["greeting"], json!("Hello"));
        assert_eq!(defaults["ending"], json!("!"));

        let mut values = serde_json::Map::new();
        values.insert("ending".into(), json!("?"));
        assert!(manifest.check_settings(&values).is_err());
        values.insert("ending".into(), json!("."));
        assert_eq!(manifest.check_settings(&values).unwrap()["ending"], json!("."));
        values.insert("unknown".into(), json!(1));
        assert!(manifest.check_settings(&values).is_err());

        // Stored values that no longer fit the schema fall back to the default.
        let mut stored = serde_json::Map::new();
        stored.insert("shout".into(), json!("loud"));
        assert_eq!(manifest.effective_settings(Some(&stored))["shout"], json!(false));
    }

    #[test]
    fn safe_paths() {
        assert!(safe_relative_path("a/b.exe"));
        assert!(safe_relative_path("a\\b.exe"));
        assert!(!safe_relative_path(""));
        assert!(!safe_relative_path("a//b"));
        assert!(!safe_relative_path("./a"));
        assert!(!safe_relative_path("\\\\server\\share"));
        assert!(!safe_relative_path("c:evil"));
    }
}
