use std::{
    env,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
};

const CACHE_DIR: &str = "wslg-cursor-theme";
const DEFAULT_CURSOR_PATH: &str =
    "~/.local/share/icons:~/.icons:/usr/share/icons:/usr/share/pixmaps:~/.cursors:/usr/share/cursors/xorg-x11";

fn cursor_environment(
    size: Option<&OsStr>,
    path: Option<&OsStr>,
    cache_dirs: &[PathBuf],
    default_path: &OsStr,
) -> (OsString, Option<OsString>) {
    let size = size
        .filter(|size| !size.is_empty())
        .unwrap_or_else(|| OsStr::new("16"))
        .to_owned();
    if cache_dirs.is_empty() {
        return (size, None);
    }

    let mut paths = Vec::new();
    for dir in cache_dirs {
        if !paths.contains(dir) {
            paths.push(dir.clone());
        }
    }
    let search_path = path.filter(|path| !path.is_empty()).unwrap_or(default_path);
    paths.extend(env::split_paths(search_path).filter(|dir| !cache_dirs.contains(dir)));
    (size, env::join_paths(paths).ok())
}

pub fn configure() {
    if !env::var_os("WSL_DISTRO_NAME").is_some_and(|name| !name.is_empty())
        && !Path::new("/mnt/wslg").is_dir()
    {
        return;
    }

    // A binary under src-tauri/target/{debug,release} can find its project cache
    // even when started from another working directory.
    let executable = env::current_exe().ok();
    let project_root = executable
        .as_deref()
        .and_then(|exe| exe.ancestors().nth(3))
        .filter(|dir| dir.file_name() == Some(OsStr::new("src-tauri")))
        .and_then(Path::parent);
    let working_dir = env::current_dir().ok();
    let home = env::var_os("HOME").filter(|home| !home.is_empty());
    let cache_dirs: Vec<_> = [
        project_root.map(|root| root.join(".hit-paint").join(CACHE_DIR)),
        working_dir.map(|dir| dir.join(".hit-paint").join(CACHE_DIR)),
        home.map(|dir| {
            PathBuf::from(dir)
                .join(".local/share/hit-paint")
                .join(CACHE_DIR)
        }),
    ]
    .into_iter()
    .flatten()
    .filter(|dir| dir.is_dir())
    .collect();

    let default_path = env::var_os("XDG_DATA_HOME")
        .filter(|dir| !dir.is_empty())
        .and_then(|dir| {
            env::join_paths(
                [PathBuf::from(dir).join("icons")]
                    .into_iter()
                    .chain(env::split_paths(DEFAULT_CURSOR_PATH).skip(1)),
            )
            .ok()
        })
        .unwrap_or_else(|| OsString::from(DEFAULT_CURSOR_PATH));
    let (size, path) = cursor_environment(
        env::var_os("XCURSOR_SIZE").as_deref(),
        env::var_os("XCURSOR_PATH").as_deref(),
        &cache_dirs,
        &default_path,
    );

    // Called at process entry, before Tauri starts GTK or creates threads.
    env::set_var("XCURSOR_SIZE", size);
    if let Some(path) = path {
        env::set_var("XCURSOR_PATH", path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepends_caches_and_keeps_existing_search_paths() {
        let project = PathBuf::from("/project/.hit-paint/wslg-cursor-theme");
        let user = PathBuf::from("/home/user/.local/share/hit-paint/wslg-cursor-theme");
        let (size, path) = cursor_environment(
            Some(OsStr::new("24")),
            Some(OsStr::new(
                "/custom:/project/.hit-paint/wslg-cursor-theme:/usr/share/icons",
            )),
            &[project.clone(), project.clone(), user.clone()],
            OsStr::new(DEFAULT_CURSOR_PATH),
        );
        assert_eq!(size, "24");
        assert_eq!(
            env::split_paths(&path.unwrap()).collect::<Vec<_>>(),
            [
                project,
                user,
                PathBuf::from("/custom"),
                PathBuf::from("/usr/share/icons")
            ]
        );
    }

    #[test]
    fn uses_default_size_and_search_paths_for_empty_values() {
        let (size, path) = cursor_environment(
            Some(OsStr::new("")),
            Some(OsStr::new("")),
            &[PathBuf::from("/cache")],
            OsStr::new(DEFAULT_CURSOR_PATH),
        );
        assert_eq!(size, "16");
        assert_eq!(
            path.unwrap(),
            format!("/cache:{DEFAULT_CURSOR_PATH}").as_str()
        );
    }

    #[test]
    fn leaves_search_path_unchanged_without_a_cache() {
        let (size, path) = cursor_environment(
            None,
            Some(OsStr::new("/custom")),
            &[],
            OsStr::new(DEFAULT_CURSOR_PATH),
        );
        assert_eq!(size, "16");
        assert_eq!(path, None);
    }
}
