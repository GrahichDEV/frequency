//! Windows Firewall for `remote-access` add-ons.
//!
//! Such an add-on connects phones directly (UDP hole punching) and falls back to a slow
//! relay when Windows drops the phone's packets. So when one is installed, Frequency asks
//! Windows once (one UAC prompt) for an inbound UDP rule for that add-on's program only.
//! If the user says no, Settings shows it and offers the same request again.

use std::path::Path;

use serde::Serialize;

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum FirewallStatus {
    /// An enabled inbound allow rule exists for the program.
    Allowed,
    /// No such rule: Windows drops direct connections from outside.
    Blocked,
    /// Not Windows, or the firewall couldn't be asked.
    Unknown,
}

/// The rule's name in "Windows Defender Firewall with Advanced Security".
fn rule_name(addon_id: &str) -> String {
    format!("Frequency add-on: {addon_id}")
}

/// `'…'` for PowerShell: single quotes doubled.
#[cfg_attr(not(windows), allow(dead_code))]
fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// Base64 of UTF-16LE, what `powershell -EncodedCommand` takes.
#[cfg_attr(not(windows), allow(dead_code))]
fn encode(script: &str) -> String {
    use base64::Engine;
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[cfg(windows)]
fn powershell(script: &str) -> Option<std::process::Output> {
    crate::tooling::hidden_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encode(script)])
        .output()
        .ok()
}

/// Whether any enabled inbound allow rule covers `program` (ours or one the user made).
#[cfg(windows)]
pub fn status(program: &Path) -> FirewallStatus {
    let script = format!(
        "$ProgressPreference = 'SilentlyContinue'; \
         $r = @(Get-NetFirewallApplicationFilter -Program {} -ErrorAction SilentlyContinue | Get-NetFirewallRule | \
         Where-Object {{ $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' }}); \
         if ($r.Count -gt 0) {{ 'allowed' }} else {{ 'blocked' }}",
        quote(&program.to_string_lossy())
    );
    match powershell(&script) {
        Some(out) if out.status.success() => match String::from_utf8_lossy(&out.stdout).trim() {
            "allowed" => FirewallStatus::Allowed,
            "blocked" => FirewallStatus::Blocked,
            _ => FirewallStatus::Unknown,
        },
        _ => FirewallStatus::Unknown,
    }
}

#[cfg(not(windows))]
pub fn status(_program: &Path) -> FirewallStatus {
    FirewallStatus::Unknown
}

/// Replaces the add-on's rule. Needs admin rights.
#[cfg_attr(not(windows), allow(dead_code))]
fn rule_script(addon_id: &str, program: &Path) -> String {
    let name = quote(&rule_name(addon_id));
    format!(
        "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; \
         Get-NetFirewallRule -DisplayName {name} -ErrorAction SilentlyContinue | Remove-NetFirewallRule; \
         New-NetFirewallRule -DisplayName {name} -Description 'Direct connections from your phone (Frequency add-on).' \
         -Direction Inbound -Program {} -Protocol UDP -Action Allow -Profile Any | Out-Null",
        quote(&program.to_string_lossy())
    )
}

/// Adds (or replaces) the add-on's inbound UDP rule. Shows the UAC prompt and waits.
#[cfg(windows)]
pub fn allow(addon_id: &str, program: &Path) -> Result<(), String> {
    // 1223 = ERROR_CANCELLED: the user said no to the UAC prompt.
    let launcher = format!(
        "try {{ $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden \
         -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','{}'; exit $p.ExitCode }} catch {{ exit 1223 }}",
        encode(&rule_script(addon_id, program))
    );
    let out = powershell(&launcher).ok_or("Windows Firewall couldn't be asked.")?;
    match out.status.code() {
        Some(0) => Ok(()),
        Some(1223) => Err("Windows didn't allow the change. Click Allow to ask again.".into()),
        _ => Err("Windows Firewall didn't accept the rule.".into()),
    }
}

#[cfg(not(windows))]
pub fn allow(_addon_id: &str, _program: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{encode, quote, rule_name};

    #[test]
    fn quotes_for_powershell() {
        assert_eq!(quote(r"C:\Users\o'neil\a.exe"), r"'C:\Users\o''neil\a.exe'");
        assert_eq!(rule_name("remote"), "Frequency add-on: remote");
    }

    #[test]
    fn encodes_utf16le_base64() {
        // "a" -> 61 00
        assert_eq!(encode("a"), "YQA=");
    }

    /// The elevated script parses and runs; without admin rights Windows refuses it.
    #[cfg(windows)]
    #[test]
    #[ignore = "runs PowerShell; cargo test -- --ignored"]
    fn rule_script_runs_until_access_is_denied() {
        let script = super::rule_script("test", std::path::Path::new(r"C:\nowhere\o'neil.exe"));
        let out = super::powershell(&script).unwrap();
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success());
        assert!(err.contains("Access is denied") || err.contains("PermissionDenied"), "{err}");
    }
}
