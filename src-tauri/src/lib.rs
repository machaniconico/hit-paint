use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

const SUPPORTED_EXTENSIONS: &[&str] = &["hitbook", "hitproj", "psd", "clip", "sut", "png", "pdf"];

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub os: String,
    pub arch: String,
    pub runtime: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ProjectFileEntry {
    pub name: String,
    pub path: String,
    pub bytes: u64,
    pub extension: String,
}

/// Atomically write binary data to `dest` via a sibling temporary file + rename.
/// Prevents half-written `.hitbook` / `.psd` / `.clip` / `.pdf` files on crash or power loss.
pub fn atomic_write_bytes(dest: &Path, data: &[u8]) -> Result<usize, String> {
    if dest.as_os_str().is_empty() {
        return Err("EMPTY_PATH".to_string());
    }
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("CREATE_DIR_FAILED: {e}"))?;
        }
    }

    let file_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "INVALID_FILE_NAME".to_string())?;
    let tmp_path = dest.with_file_name(format!(".{file_name}.tmp.{}", std::process::id()));

    fs::write(&tmp_path, data).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("WRITE_TMP_FAILED: {e}")
    })?;

    fs::rename(&tmp_path, dest).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("RENAME_FAILED: {e}")
    })?;

    Ok(data.len())
}

/// List supported HIT Paint / EX files inside `dir`.
pub fn list_supported_files(dir: &Path) -> Result<Vec<ProjectFileEntry>, String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("READ_DIR_FAILED: {e}"))?;
    let mut results = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if !SUPPORTED_EXTENSIONS.contains(&ext.as_str()) {
            continue;
        }
        let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        results.push(ProjectFileEntry {
            name,
            path: path.to_string_lossy().to_string(),
            bytes,
            extension: ext,
        });
    }
    results.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(results)
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        name: "HIT Paint EX".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        runtime: "Rust / Tauri v2".to_string(),
    }
}

#[tauri::command]
fn save_binary_file(path: String, bytes: Vec<u8>) -> Result<usize, String> {
    atomic_write_bytes(&PathBuf::from(path), &bytes)
}

#[tauri::command]
fn read_binary_file(path: String) -> Result<Vec<u8>, String> {
    fs::read(&path).map_err(|e| format!("READ_FILE_FAILED: {e}"))
}

#[tauri::command]
fn list_project_files(dir: String) -> Result<Vec<ProjectFileEntry>, String> {
    list_supported_files(&PathBuf::from(dir))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            app_info,
            save_binary_file,
            read_binary_file,
            list_project_files,
        ])
        .run(tauri::generate_context!())
        .expect("error while running HIT Paint EX desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_write_and_read_roundtrip() {
        let dir = std::env::temp_dir().join(format!("hitpaint-rust-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let target = dir.join("vol1.hitbook");
        let payload = b"PK\x03\x04hitbook-test-payload";

        let written = atomic_write_bytes(&target, payload).expect("atomic write succeeds");
        assert_eq!(written, payload.len());
        let read_back = fs::read(&target).expect("read back succeeds");
        assert_eq!(read_back, payload);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lists_only_supported_project_extensions() {
        let dir = std::env::temp_dir().join(format!("hitpaint-rust-list-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("chapter1.hitbook"), b"1234").unwrap();
        fs::write(dir.join("cover.psd"), b"567890").unwrap();
        fs::write(dir.join("notes.txt"), b"ignored").unwrap();

        let listed = list_supported_files(&dir).expect("list succeeds");
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].name, "chapter1.hitbook");
        assert_eq!(listed[1].name, "cover.psd");

        let _ = fs::remove_dir_all(&dir);
    }
}
