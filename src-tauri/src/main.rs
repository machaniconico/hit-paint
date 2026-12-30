#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
mod wslg_cursor;

fn main() {
    #[cfg(target_os = "linux")]
    wslg_cursor::configure();

    hit_paint_desktop_lib::run();
}
