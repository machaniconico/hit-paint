use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

const SUPPORTED_EXTENSIONS: &[&str] = &["hitbook", "hitproj", "psd", "clip", "sut", "png", "pdf"];

// FIPS 180-4 SHA-256 round constants
const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// Native Rust FIPS 180-4 SHA-256 returning lowercase 64-char hex digest.
/// Used for high-speed `.hitbook` 256x256 tile content addressing.
pub fn sha256_hex(data: &[u8]) -> String {
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    format!(
        "{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}",
        h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]
    )
}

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

#[derive(Debug, Deserialize)]
pub struct NamedFramePayload {
    pub name: String,
    pub bytes: Vec<u8>,
}

/// Atomically write binary data to `dest` via a sibling temporary file + rename.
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

/// Write sequential frames (e.g. timelapse / animation export) atomically into `dir`.
pub fn export_frames_to_dir(dir: &Path, frames: &[NamedFramePayload]) -> Result<usize, String> {
    fs::create_dir_all(dir).map_err(|e| format!("CREATE_DIR_FAILED: {e}"))?;
    let mut count = 0;
    for frame in frames {
        // Reject path traversal in frame filenames
        if frame.name.contains('/') || frame.name.contains('\\') || frame.name.contains("..") {
            return Err(format!("INVALID_FRAME_NAME: {}", frame.name));
        }
        atomic_write_bytes(&dir.join(&frame.name), &frame.bytes)?;
        count += 1;
    }
    Ok(count)
}

pub fn resolve_default_projects_dir() -> PathBuf {
    let base = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("Documents").join("HIT-Paint-EX")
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
fn native_sha256(bytes: Vec<u8>) -> String {
    sha256_hex(&bytes)
}

#[tauri::command]
fn get_default_projects_dir() -> String {
    resolve_default_projects_dir().to_string_lossy().to_string()
}

#[tauri::command]
fn file_exists(path: String) -> bool {
    Path::new(&path).is_file()
}

#[tauri::command]
fn save_binary_file(path: String, bytes: Vec<u8>) -> Result<usize, String> {
    atomic_write_bytes(&PathBuf::from(path), &bytes)
}

fn read_regular_file_bytes(path: &Path) -> Result<Vec<u8>, String> {
    let meta = fs::metadata(path).map_err(|e| format!("READ_FILE_FAILED: {e}"))?;
    if !meta.is_file() {
        return Err("NOT_A_REGULAR_FILE".to_string());
    }
    fs::read(path).map_err(|e| format!("READ_FILE_FAILED: {e}"))
}

#[tauri::command]
fn read_binary_file(path: String) -> Result<Vec<u8>, String> {
    read_regular_file_bytes(Path::new(&path))
}

#[tauri::command]
fn list_project_files(dir: String) -> Result<Vec<ProjectFileEntry>, String> {
    list_supported_files(&PathBuf::from(dir))
}

#[tauri::command]
fn export_timelapse_folder(dir: String, frames: Vec<NamedFramePayload>) -> Result<usize, String> {
    export_frames_to_dir(&PathBuf::from(dir), &frames)
}

/// Build strict-CFR FFmpeg arguments for MP4 (H.264) or MOV (ProRes 422 HQ) with optional WAV audio.
pub fn build_ffmpeg_args(
    frame_pattern: &str,
    audio_wav_path: Option<&str>,
    output_path: &str,
    fps_num: u32,
    fps_den: u32,
    format: &str,
) -> Vec<String> {
    let fps = format!("{}/{}", fps_num.max(1), fps_den.max(1));
    let mut args = vec![
        "-y".to_string(),
        "-framerate".to_string(),
        fps.clone(),
        "-i".to_string(),
        frame_pattern.to_string(),
    ];
    if let Some(wav) = audio_wav_path {
        if !wav.is_empty() {
            args.push("-i".to_string());
            args.push(wav.to_string());
        }
    }
    if format.eq_ignore_ascii_case("mov") {
        args.extend([
            "-c:v".to_string(),
            "prores_ks".to_string(),
            "-profile:v".to_string(),
            "3".to_string(),
            "-r".to_string(),
            fps,
        ]);
    } else {
        args.extend([
            "-c:v".to_string(),
            "libx264".to_string(),
            "-pix_fmt".to_string(),
            "yuv420p".to_string(),
            "-r".to_string(),
            fps,
        ]);
    }
    if audio_wav_path.map(|s| !s.is_empty()).unwrap_or(false) {
        args.extend(["-c:a".to_string(), "aac".to_string(), "-shortest".to_string()]);
    }
    args.push(output_path.to_string());
    args
}

#[tauri::command]
fn check_ffmpeg_available() -> bool {
    std::process::Command::new("ffmpeg")
        .arg("-version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[tauri::command]
fn encode_video_native(
    frame_pattern: String,
    audio_wav_path: Option<String>,
    output_path: String,
    fps_num: u32,
    fps_den: u32,
    format: String,
) -> Result<String, String> {
    let args = build_ffmpeg_args(
        &frame_pattern,
        audio_wav_path.as_deref(),
        &output_path,
        fps_num,
        fps_den,
        &format,
    );
    let output = std::process::Command::new("ffmpeg")
        .args(&args)
        .output()
        .map_err(|e| format!("FFMPEG_NOT_AVAILABLE: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("FFMPEG_ENCODE_FAILED: {stderr}"));
    }
    Ok(output_path)
}

const FONT_EXTENSIONS: &[&str] = &["ttf", "otf", "ttc", "woff2"];

/// フォント列挙の最大収集件数（無制限走査・巨大応答による DoS 防止）。
pub const MAX_FONT_RESULTS: usize = 4096;

/// Recursively collect unique font family stems from a directory (bounded depth / count).
/// シンボリックリンクは辿らない（探索ルート外への脱出と循環を防ぐ）。
pub fn collect_fonts_in_dir(dir: &Path, max_depth: usize, out: &mut Vec<String>) {
    collect_fonts_in_dir_limited(dir, max_depth, MAX_FONT_RESULTS, out);
}

/// `collect_fonts_in_dir` の件数上限指定版。`out.len()` が `max_results` に達したら打ち切る。
pub fn collect_fonts_in_dir_limited(
    dir: &Path,
    max_depth: usize,
    max_results: usize,
    out: &mut Vec<String>,
) {
    if max_depth == 0 || out.len() >= max_results {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= max_results {
            return;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        // file_type() は symlink 先を辿らない。リンクは常に除外する。
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            collect_fonts_in_dir_limited(&path, max_depth - 1, max_results, out);
        } else if file_type.is_file() {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default();
            if FONT_EXTENSIONS.contains(&ext.as_str()) {
                if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                    let clean = stem.replace(['_', '-'], " ");
                    if !clean.is_empty() {
                        out.push(clean);
                    }
                }
            }
        }
    }
}

/// Enumerate installed OS system fonts across Linux / macOS / Windows standard font dirs.
pub fn list_system_fonts() -> Vec<String> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Ok(windir) = std::env::var("WINDIR") {
            dirs.push(PathBuf::from(windir).join("Fonts"));
        }
        // ユーザー単位でインストールされたフォント
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            dirs.push(PathBuf::from(local).join("Microsoft").join("Windows").join("Fonts"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        dirs.push(PathBuf::from("/System/Library/Fonts"));
        dirs.push(PathBuf::from("/Library/Fonts"));
        if let Ok(home) = std::env::var("HOME") {
            dirs.push(PathBuf::from(home).join("Library/Fonts"));
        }
    }
    #[cfg(target_os = "linux")]
    {
        dirs.push(PathBuf::from("/usr/share/fonts"));
        dirs.push(PathBuf::from("/usr/local/share/fonts"));
        if let Ok(home) = std::env::var("HOME") {
            dirs.push(PathBuf::from(&home).join(".local/share/fonts"));
            dirs.push(PathBuf::from(&home).join(".fonts"));
        }
    }

    let mut fonts = Vec::new();
    for d in dirs {
        if fonts.len() >= MAX_FONT_RESULTS {
            break;
        }
        collect_fonts_in_dir(&d, 4, &mut fonts);
    }
    fonts.sort();
    fonts.dedup();
    fonts.truncate(MAX_FONT_RESULTS);
    fonts
}

#[tauri::command]
fn list_system_fonts_cmd() -> Vec<String> {
    list_system_fonts()
}

pub fn extract_launch_file_args(args: &[String]) -> Vec<String> {
    extract_launch_file_args_os(args)
}

pub fn extract_launch_file_args_os<I, S>(args: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut files = Vec::new();
    for arg in args.into_iter().skip(1) {
        if let Some(path) = arg.as_ref().to_str().filter(|arg| !arg.starts_with('-')) {
            push_supported_launch_path(&mut files, path);
        }
    }
    files
}

pub fn extract_opened_file_urls(urls: &[tauri::Url]) -> Vec<String> {
    let mut files = Vec::new();
    for url in urls.iter().filter(|url| url.scheme() == "file") {
        if let Ok(path) = url.to_file_path() {
            if let Some(path) = path.to_str() {
                push_supported_launch_path(&mut files, path);
            }
        }
    }
    files
}

fn push_supported_launch_path(files: &mut Vec<String>, path: &str) {
    let supported = Path::new(path)
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| SUPPORTED_EXTENSIONS.iter().any(|e| ext.eq_ignore_ascii_case(e)));
    if supported && !files.iter().any(|file| file == path) {
        files.push(path.to_owned());
    }
}

struct LaunchFilesState(std::sync::Mutex<Vec<String>>);

#[tauri::command]
fn take_launch_files(state: tauri::State<LaunchFilesState>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().unwrap_or_else(|err| err.into_inner()))
}

pub fn menu_action_id_to_event(id: &str) -> Option<&'static str> {
    match id {
        "menu:new" => Some("new"),
        "menu:open" => Some("open"),
        "menu:save" => Some("save"),
        "menu:undo" => Some("undo"),
        "menu:redo" => Some("redo"),
        "menu:zoom-in" => Some("zoom-in"),
        "menu:zoom-out" => Some("zoom-out"),
        "menu:zoom-fit" => Some("zoom-fit"),
        "menu:check-updates" => Some("check-updates"),
        _ => None,
    }
}

fn version_parts(version: &str) -> Option<[u64; 3]> {
    let mut parts = version.strip_prefix('v').unwrap_or(version).split('.');
    let mut result = [0; 3];
    for value in &mut result {
        let part = parts.next()?;
        if !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *value = part.parse().ok()?;
    }
    parts.next().is_none().then_some(result)
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    matches!((version_parts(current), version_parts(latest)), (Some(a), Some(b)) if b > a)
}

#[derive(Debug, Serialize)]
pub struct UpdateCheckResult {
    pub tag_name: String,
    pub html_url: String,
    pub sha256sums_url: Option<String>,
    pub update_available: bool,
}

pub fn parse_latest_release_info(
    current_version: &str,
    json: &str,
) -> Result<UpdateCheckResult, String> {
    #[derive(Deserialize)]
    struct Release {
        tag_name: String,
        html_url: String,
        #[serde(default)]
        assets: Vec<Asset>,
    }
    #[derive(Deserialize)]
    struct Asset {
        name: String,
        browser_download_url: Option<String>,
    }
    let release: Release = serde_json::from_str(json).map_err(|e| e.to_string())?;
    if version_parts(&release.tag_name).is_none()
        || version_parts(current_version).is_none()
        || release.html_url.trim().is_empty()
    {
        return Err("Invalid release metadata".into());
    }
    Ok(UpdateCheckResult {
        update_available: is_newer_version(current_version, &release.tag_name),
        tag_name: release.tag_name,
        html_url: release.html_url,
        sha256sums_url: release
            .assets
            .into_iter()
            .find(|asset| asset.name == "SHA256SUMS.txt")
            .and_then(|asset| asset.browser_download_url),
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let files = extract_launch_file_args_os(std::env::args_os());
    let builder = tauri::Builder::default().manage(LaunchFilesState(files.into()));
    #[cfg(desktop)]
    let builder = builder.setup(|app| {
        use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
        use tauri::Emitter;

        let file = SubmenuBuilder::new(app, "File")
            .text("menu:new", "New…")
            .text("menu:open", "Open…")
            .item(&PredefinedMenuItem::separator(app)?)
            .text("menu:save", "Save")
            .build()?;
        let edit = SubmenuBuilder::new(app, "Edit")
            .text("menu:undo", "Undo")
            .text("menu:redo", "Redo")
            .build()?;
        let view = SubmenuBuilder::new(app, "View")
            .text("menu:zoom-in", "Zoom In")
            .text("menu:zoom-out", "Zoom Out")
            .text("menu:zoom-fit", "Fit to View")
            .build()?;
        let updates =
            MenuItemBuilder::with_id("menu:check-updates", "Check for Updates…").build(app)?;
        let help = SubmenuBuilder::new(app, "Help").item(&updates).build()?;
        let menu = MenuBuilder::new(app);
        #[cfg(target_os = "macos")]
        let menu = menu.item(&SubmenuBuilder::new(app, "HIT Paint EX").quit().build()?);
        app.set_menu(menu.items(&[&file, &edit, &view, &help]).build()?)?;
        app.on_menu_event(|app, event| {
            if let Some(action) = menu_action_id_to_event(event.id().as_ref()) {
                let _ = app.emit("hitpaint://menu-action", action);
            }
        });
        Ok(())
    });
    builder
        .invoke_handler(tauri::generate_handler![
            take_launch_files,
            app_info,
            native_sha256,
            get_default_projects_dir,
            file_exists,
            save_binary_file,
            read_binary_file,
            list_project_files,
            export_timelapse_folder,
            check_ffmpeg_available,
            encode_video_native,
            list_system_fonts_cmd,
        ])
        .build(tauri::generate_context!())
        .expect("error while building HIT Paint EX desktop application")
        .run(|_app, _event| {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = _event {
                use tauri::{Emitter, Manager};

                let paths = extract_opened_file_urls(&urls);
                if !paths.is_empty() {
                    let state = _app.state::<LaunchFilesState>();
                    {
                        let mut pending = state.0.lock().unwrap_or_else(|err| err.into_inner());
                        for path in paths {
                            if !pending.contains(&path) {
                                pending.push(path);
                            }
                        }
                    }
                    let _ = _app.emit("hitpaint://open-files", ());
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_files_filter_and_preserve_order() {
        let args = [
            "app.psd",
            "--flag.clip",
            "-x.sut",
            "a.PsD",
            "x.txt",
            "b.SUT",
            "a.PsD",
            "c.hitbook",
        ];
        assert_eq!(
            extract_launch_file_args(&args.map(String::from)),
            ["a.PsD", "b.SUT", "c.hitbook"]
        );
        assert!(extract_launch_file_args(&[]).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn launch_files_skip_non_utf8_arguments() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let args = [
            OsString::from("app"),
            OsString::from("a.PsD"),
            OsString::from_vec(b"\xff.psd".to_vec()),
            OsString::from("--flag.clip"),
            OsString::from("a.PsD"),
            OsString::from("b.clip"),
        ];
        assert_eq!(extract_launch_file_args_os(args), ["a.PsD", "b.clip"]);
    }

    #[test]
    fn opened_urls_decode_paths_and_filter_in_order() {
        let dir = std::env::temp_dir();
        let first = dir.join("first drawing.PsD");
        let second = dir.join("second.SUT");
        let first_url = tauri::Url::from_file_path(&first).unwrap();
        let urls = [
            first_url.clone(),
            tauri::Url::parse("https://example.com/other.psd").unwrap(),
            tauri::Url::from_file_path(dir.join("other.txt")).unwrap(),
            tauri::Url::from_file_path(&second).unwrap(),
            first_url,
        ];
        assert_eq!(
            extract_opened_file_urls(&urls),
            [first.to_str().unwrap(), second.to_str().unwrap()]
        );
    }

    #[cfg(unix)]
    #[test]
    fn opened_urls_skip_non_utf8_paths() {
        let url = tauri::Url::parse("file:///tmp/%FF.psd").unwrap();
        assert!(url.to_file_path().unwrap().to_str().is_none());
        assert!(extract_opened_file_urls(&[url]).is_empty());
    }

    #[test]
    fn menu_actions_are_allowlisted() {
        for action in [
            "new",
            "open",
            "save",
            "undo",
            "redo",
            "zoom-in",
            "zoom-out",
            "zoom-fit",
            "check-updates",
        ] {
            assert_eq!(
                menu_action_id_to_event(&format!("menu:{action}")),
                Some(action)
            );
        }
        assert_eq!(menu_action_id_to_event("menu:quit"), None);
        assert_eq!(menu_action_id_to_event("open"), None);
    }

    #[test]
    fn compares_numeric_versions() {
        for next in ["v2.0.0", "1.10.0", "1.2.10"] {
            assert!(is_newer_version("v1.2.9", next));
            assert!(!is_newer_version(next, "1.2.9"));
        }
        assert!(!is_newer_version("v1.2.3", "1.2.3"));
        for bad in [
            "",
            "2.0",
            "2..1",
            "v2.a.0",
            "2.0.1-beta",
            "2.0.1.0",
            "+2.0.0",
        ] {
            assert!(!is_newer_version("1.0.0", bad));
            assert!(!is_newer_version(bad, "3.0.0"));
        }
    }

    #[test]
    fn parses_release_and_optional_checksums() {
        let json = r#"{"tag_name":"v0.4.0","html_url":"https://example.com/release","assets":[
            {"name":"installer.exe"},{"name":"SHA256SUMS.txt","browser_download_url":"https://example.com/sums"}]}"#;
        let info = parse_latest_release_info("0.3.0", json).unwrap();
        assert!(info.update_available);
        assert_eq!(info.tag_name, "v0.4.0");
        assert_eq!(info.html_url, "https://example.com/release");
        assert_eq!(
            info.sha256sums_url.as_deref(),
            Some("https://example.com/sums")
        );
        let current = parse_latest_release_info(
            "0.3.0",
            r#"{"tag_name":"0.3.0","html_url":"https://example.com"}"#,
        )
        .unwrap();
        assert!(!current.update_available);
        assert!(current.sha256sums_url.is_none());
        assert!(parse_latest_release_info("0.3.0", "{").is_err());
        assert!(parse_latest_release_info("0.3.0", "{}").is_err());
    }

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn atomic_write_and_read_roundtrip() {
        let dir = std::env::temp_dir().join(format!("hitpaint-rust-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let target = dir.join("vol1.hitbook");
        let payload = b"PK\x03\x04hitbook-test-payload";

        let written = atomic_write_bytes(&target, payload).expect("atomic write succeeds");
        assert_eq!(written, payload.len());
        let read_back = read_regular_file_bytes(&target).expect("read back succeeds");
        assert_eq!(read_back, payload);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn read_binary_file_rejects_fifo_without_a_writer() {
        let fifo = std::env::temp_dir().join(format!("hitpaint-fifo-{}.psd", std::process::id()));
        assert!(std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success());

        // Bound the wait even if a regression blocks the reader on open.
        let path = fifo.to_str().unwrap().to_owned();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || tx.send(read_binary_file(path)).unwrap());
        let result = rx.recv_timeout(std::time::Duration::from_secs(2));
        fs::remove_file(fifo).unwrap();
        assert_eq!(result.unwrap(), Err("NOT_A_REGULAR_FILE".to_string()));
    }

    #[test]
    fn file_exists_reports_existing_files_only() {
        let dir = std::env::temp_dir().join(format!("hitpaint-rust-exists-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("present.hitbook");
        fs::write(&file, b"x").unwrap();

        assert!(file_exists(file.to_string_lossy().to_string()));
        assert!(!file_exists(dir.to_string_lossy().to_string()));
        assert!(!file_exists(dir.join("missing.hitbook").to_string_lossy().to_string()));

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

    #[test]
    fn exports_timelapse_folder_and_blocks_path_traversal() {
        let dir = std::env::temp_dir().join(format!("hitpaint-rust-tl-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        let frames = vec![
            NamedFramePayload { name: "f0001.png".to_string(), bytes: vec![1, 2, 3] },
            NamedFramePayload { name: "f0002.png".to_string(), bytes: vec![4, 5, 6] },
        ];
        assert_eq!(export_frames_to_dir(&dir, &frames).unwrap(), 2);
        assert_eq!(fs::read(dir.join("f0002.png")).unwrap(), vec![4, 5, 6]);

        let bad = vec![NamedFramePayload { name: "../escape.png".to_string(), bytes: vec![0] }];
        assert!(export_frames_to_dir(&dir, &bad).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn builds_strict_cfr_ffmpeg_args_for_mp4_and_mov() {
        let mp4 = build_ffmpeg_args("frame_%04d.png", Some("audio.wav"), "out.mp4", 24000, 1001, "mp4");
        assert!(mp4.contains(&"24000/1001".to_string()));
        assert!(mp4.contains(&"libx264".to_string()));
        assert!(mp4.contains(&"audio.wav".to_string()));
        assert!(mp4.contains(&"aac".to_string()));

        let mov = build_ffmpeg_args("frame_%04d.png", None, "out.mov", 24, 1, "mov");
        assert!(mov.contains(&"prores_ks".to_string()));
        assert!(!mov.contains(&"aac".to_string()));
    }

    #[test]
    fn collects_only_font_files_recursively() {
        let dir = std::env::temp_dir().join(format!("hitpaint-rust-fonts-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let sub = dir.join("jp");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("NotoSansJP-Regular.otf"), b"OTTO").unwrap();
        fs::write(dir.join("DejaVu_Sans.ttf"), b"\x00\x01\x00\x00").unwrap();
        fs::write(dir.join("readme.md"), b"ignored").unwrap();

        let mut fonts = Vec::new();
        collect_fonts_in_dir(&dir, 3, &mut fonts);
        fonts.sort();
        assert_eq!(fonts, vec!["DejaVu Sans".to_string(), "NotoSansJP Regular".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinks_and_does_not_escape_root() {
        let base = std::env::temp_dir().join(format!("hitpaint-rust-fonts-sym-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("root");
        let outside = base.join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("Secret.ttf"), b"x").unwrap();
        fs::write(root.join("Real.ttf"), b"x").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("escape")).unwrap();
        std::os::unix::fs::symlink(outside.join("Secret.ttf"), root.join("Linked.ttf")).unwrap();

        let mut fonts = Vec::new();
        collect_fonts_in_dir(&root, 4, &mut fonts);
        assert_eq!(fonts, vec!["Real".to_string()]);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn stops_collecting_at_result_limit() {
        let dir = std::env::temp_dir().join(format!("hitpaint-rust-fonts-cap-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub")).unwrap();
        for i in 0..10 {
            fs::write(dir.join(format!("F{i}.ttf")), b"x").unwrap();
            fs::write(dir.join("sub").join(format!("G{i}.otf")), b"x").unwrap();
        }
        let mut fonts = Vec::new();
        collect_fonts_in_dir_limited(&dir, 4, 5, &mut fonts);
        assert_eq!(fonts.len(), 5);

        let mut all = Vec::new();
        collect_fonts_in_dir_limited(&dir, 4, MAX_FONT_RESULTS, &mut all);
        assert_eq!(all.len(), 20);
        assert!(MAX_FONT_RESULTS >= 1024);

        let _ = fs::remove_dir_all(&dir);
    }
}
