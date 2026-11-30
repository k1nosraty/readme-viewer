use std::path::{Path, PathBuf};
use std::sync::Mutex;
#[cfg(target_os = "linux")]
use gtk::{pango::prelude::FontFamilyExt, prelude::WidgetExt};
use tauri::{Emitter, Manager};
use tauri_plugin_fs::FsExt;

mod atomic_file;
#[cfg(desktop)]
mod session_files;
mod visual_preview;
#[cfg(target_os = "windows")]
mod windows_native;

#[tauri::command]
async fn write_document_atomic(
    app: tauri::AppHandle,
    path: String,
    bytes: Vec<u8>,
    expected_hash: Option<String>,
) -> Result<String, String> {
    let target = atomic_file::resolve_path(Path::new(&path)).map_err(|e| e.to_string())?;
    if !app.fs_scope().is_allowed(&path) || !app.fs_scope().is_allowed(&target) {
        return Err("Select a save destination using the file dialog first".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        atomic_file::write(&target, &bytes, expected_hash.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Default)]
struct DroppedDirectories(Mutex<Vec<PathBuf>>);

#[cfg(any(target_os = "windows", target_os = "linux"))]
struct PendingActivations(Mutex<Option<Vec<String>>>);

fn document_paths(args: impl Iterator<Item = String>, cwd: &Path) -> Vec<String> {
    args.filter(|arg| !arg.starts_with('-'))
        .filter_map(|arg| {
            let path = PathBuf::from(arg);
            let path = if path.is_absolute() {
                path
            } else {
                cwd.join(path)
            };
            let path = path.canonicalize().ok()?;
            path.is_file().then(|| path.to_string_lossy().into_owned())
        })
        .collect()
}

fn allow_documents(app: &tauri::AppHandle, paths: &[String]) {
    for path in paths {
        let _ = app.fs_scope().allow_file(path);
    }
}

fn record_dropped_directories(app: &tauri::AppHandle, paths: &[PathBuf]) {
    let state = app.state::<DroppedDirectories>();
    if let Ok(mut directories) = state.0.lock() {
        for path in paths {
            if let Ok(path) = path.canonicalize() {
                if path.is_dir() && !directories.contains(&path) {
                    directories.push(path);
                }
            }
        }
    };
}

fn is_readme_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "readme.md"
            | "readme.markdown"
            | "readme.mdown"
            | "readme.mdwn"
            | "readme.mkd"
            | "readme.txt"
    )
}

fn find_readme(directory: &Path, depth: usize) -> Option<PathBuf> {
    let mut entries: Vec<_> = std::fs::read_dir(directory)
        .ok()?
        .filter_map(Result::ok)
        .collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in &entries {
        let kind = entry.file_type().ok()?;
        if kind.is_file() && is_readme_name(&entry.file_name().to_string_lossy()) {
            return entry.path().canonicalize().ok();
        }
    }
    if depth > 0 {
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "node_modules" {
                continue;
            }
            if entry.file_type().ok()?.is_dir() {
                if let Some(path) = find_readme(&entry.path(), depth - 1) {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn find_readmes(directory: &Path, depth: usize, found: &mut Vec<PathBuf>) {
    let mut entries: Vec<_> = std::fs::read_dir(directory)
        .map(|dir| dir.filter_map(Result::ok).collect())
        .unwrap_or_default();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in &entries {
        if entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
            && is_readme_name(&entry.file_name().to_string_lossy())
        {
            if let Ok(path) = entry.path().canonicalize() {
                found.push(path);
            }
        }
    }
    if depth == 0 {
        return;
    }
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            find_readmes(&entry.path(), depth - 1, found);
        }
    }
}

#[tauri::command]
fn resolve_document_path(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let path = PathBuf::from(path)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let path = if path.is_dir() {
        let state = app.state::<DroppedDirectories>();
        let directories = state.0.lock().map_err(|e| e.to_string())?;
        if !directories.contains(&path) {
            return Err("Drop a folder to open its README".into());
        }
        find_readme(&path, 3).ok_or("No README found within three directory levels")?
    } else {
        if !app.fs_scope().is_allowed(&path)
            && !(is_markdown_document(&path) && app.asset_protocol_scope().is_allowed(&path))
        {
            return Err("Select a document using Open first".into());
        }
        path
    };
    if !path.is_file() {
        return Err("Expected a document file".into());
    }
    app.fs_scope()
        .allow_file(&path)
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
fn resolve_dropped_paths(app: tauri::AppHandle, paths: Vec<String>) -> Result<Vec<String>, String> {
    let mut documents = Vec::new();
    for path in paths {
        let path = PathBuf::from(path)
            .canonicalize()
            .map_err(|e| e.to_string())?;
        if path.is_dir() {
            let allowed = {
                let state = app.state::<DroppedDirectories>();
                state
                    .0
                    .lock()
                    .map_err(|e| e.to_string())?
                    .contains(&path)
            };
            if allowed {
                find_readmes(&path, 3, &mut documents);
            }
        } else if path.is_file() && app.fs_scope().is_allowed(&path) {
            documents.push(path);
        }
    }
    let mut resolved = Vec::new();
    for path in documents {
        app.fs_scope()
            .allow_file(&path)
            .map_err(|e| e.to_string())?;
        resolved.push(path.to_string_lossy().into_owned());
    }
    Ok(resolved)
}

#[tauri::command]
fn startup_paths(app: tauri::AppHandle) -> Vec<String> {
    let mut paths = startup_paths_inner(&app);
    paths.truncate(1);
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    if let Ok(mut pending) = app.state::<PendingActivations>().0.lock() {
        paths.extend(pending.take().unwrap_or_default());
    }
    paths
}

fn is_markdown_document(path: &Path) -> bool {
    let extension = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    path.is_file()
        && matches!(
            extension.as_str(),
            "md" | "markdown" | "mdown" | "mdwn" | "mkd" | "txt"
        )
}

// A link clicked inside an open document may lead to another Markdown file or a
// folder's README. Only Markdown/text documents are ever granted, never other files.
#[tauri::command]
fn open_linked_document(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let path = PathBuf::from(path)
        .canonicalize()
        .map_err(|_| "The linked document does not exist".to_string())?;
    let path = if path.is_dir() {
        find_readme(&path, 0).ok_or("No README found in the linked folder")?
    } else {
        path
    };
    if !is_markdown_document(&path) {
        return Err("Expected a Markdown or text document".into());
    }
    app.fs_scope()
        .allow_file(&path)
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

fn startup_paths_inner(app: &tauri::AppHandle) -> Vec<String> {
    #[cfg(desktop)]
    {
        let cwd = std::env::current_dir().unwrap_or_default();
        let paths = document_paths(std::env::args().skip(1), &cwd);
        allow_documents(app, &paths);
        paths
    }
    #[cfg(mobile)]
    {
        let _ = app;
        Vec::new()
    }
}

// Only a document selected by the native picker, launch arguments or OS drop
// can authorize its parent for read-only asset protocol image access.
#[tauri::command]
fn authorize_document_directory(app: tauri::AppHandle, path: String) -> Result<(), String> {
    if !app.fs_scope().is_allowed(&path) {
        return Err("Select a document using Open first".into());
    }
    let path = PathBuf::from(path)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if !path.is_file() {
        return Err("Expected a document file".into());
    }
    if let Some(parent) = path.parent() {
        app.asset_protocol_scope()
            .allow_directory(parent, true)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(desktop)]
fn write_browser_preview(directory: &Path, html: &str) -> Result<PathBuf, String> {
    use std::io::Write;
    if html.len() > 8 * 1024 * 1024 || !html.starts_with("<!DOCTYPE html>") || !html.contains("<head>") {
        return Err("Expected a standalone HTML preview smaller than 8 MiB".into());
    }
    std::fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let mut old: Vec<_> = std::fs::read_dir(directory).map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("preview-")
            && entry.path().extension().and_then(|s| s.to_str()) == Some("html"))
        .collect();
    old.sort_by_key(|entry| entry.file_name());
    let remove = old.len().saturating_sub(7);
    for entry in old.into_iter().take(remove) { let _ = std::fs::remove_file(entry.path()); }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?.as_nanos();
    let path = directory.join(format!("preview-{stamp}.html"));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let policy = "<head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src https: http: file: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">";
    options.open(&path).map_err(|e| e.to_string())?
        .write_all(html.replacen("<head>", policy, 1).as_bytes()).map_err(|e| e.to_string())?;
    Ok(path)
}

#[tauri::command]
fn preview_in_browser(app: tauri::AppHandle, html: String) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_opener::OpenerExt;
        let directory = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("browser-previews");
        let path = write_browser_preview(&directory, &html)?;
        app.opener().open_path(path.to_string_lossy().into_owned(), None::<&str>).map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    { let _ = (app, html); Err("Local browser previews require the desktop app".into()) }
}

#[cfg(all(test, desktop))]
mod browser_preview_tests {
    use super::*;
    #[test]
    fn browser_preview_is_bounded_and_disables_scripts() {
        let directory = std::env::temp_dir().join(format!("readme-preview-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        assert!(write_browser_preview(&directory, "not html").is_err());
        for _ in 0..10 {
            let path = write_browser_preview(&directory, "<!DOCTYPE html><head></head><body>note</body>").unwrap();
            assert!(std::fs::read_to_string(path).unwrap().contains("default-src 'none'"));
        }
        assert!(std::fs::read_dir(&directory).unwrap().count() <= 8);
        std::fs::remove_dir_all(directory).unwrap();
    }
}

#[tauri::command]
fn update_platform() -> (&'static str, &'static str) {
    (std::env::consts::OS, std::env::consts::ARCH)
}

#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    #[cfg(desktop)]
    app.restart();
    #[cfg(mobile)]
    let _ = app;
}

#[tauri::command]
fn set_window_backdrop(window: tauri::WebviewWindow) -> bool {
    #[cfg(target_os = "windows")]
    {
        windows_native::round_window(&window);
        false
    }
    #[cfg(target_os = "linux")]
    {
        window
            .gtk_window()
            .ok()
            .and_then(|native| WidgetExt::screen(&native))
            .is_some_and(|screen| screen.is_composited())
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = window;
        false
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
async fn installed_font_families() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        windows_native::installed_font_families().map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(target_os = "linux")]
#[tauri::command]
fn installed_font_families(window: tauri::WebviewWindow) -> Result<Vec<String>, String> {
    let native = window.gtk_window().map_err(|error| error.to_string())?;
    Ok(native
        .pango_context()
        .list_families()
        .into_iter()
        .map(|family| family.name().into())
        .collect())
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
#[tauri::command]
fn installed_font_families() -> Vec<String> {
    Vec::new()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let builder = builder
        .manage(PendingActivations(Mutex::new(Some(Vec::new()))))
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Finished {
                let window = webview.window();
                std::thread::spawn(move || {
                    // Recover from a failed frontend bridge after navigation, even on a slow launch.
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    if matches!(window.is_visible(), Ok(false)) {
                        let _ = window.show();
                    }
                });
            }
        });
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
        let paths = document_paths(args.into_iter().skip(1), Path::new(&cwd));
        allow_documents(app, &paths);
        #[cfg(any(target_os = "windows", target_os = "linux"))]
        if let Ok(mut pending) = app.state::<PendingActivations>().0.lock() {
            if let Some(queue) = pending.as_mut() {
                queue.extend(paths.into_iter().take(1));
                return;
            }
        }
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.set_focus();
        }
        let _ = app.emit_to("main", "native-open", paths);
    }));
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(DroppedDirectories::default())
        .manage(visual_preview::Previews::default())
        .register_asynchronous_uri_scheme_protocol("rvpreview", |context, request, responder| {
            let app = context.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(visual_preview::respond(&app.state::<visual_preview::Previews>(), request));
            });
        })
        .invoke_handler(tauri::generate_handler![
            update_platform,
            restart_app,
            set_window_backdrop,
            installed_font_families,
            write_document_atomic,
            startup_paths,
            authorize_document_directory,
            resolve_document_path,
            resolve_dropped_paths,
            open_linked_document,
            preview_in_browser,
            #[cfg(desktop)]
            session_files::remember_session_files,
            #[cfg(desktop)]
            session_files::restore_session_files,
            visual_preview::mount_visual_preview,
            visual_preview::unmount_visual_preview
        ])
        .on_window_event(|window, event| {
            #[cfg(target_os = "windows")]
            if window.label() == "main" && matches!(
                event, tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. }
            ) && !window.is_minimized().unwrap_or(false) {
                if let Ok(hwnd) = window.hwnd() {
                    windows_native::update_window_region(
                        hwnd,
                        window.scale_factor().unwrap_or(1.0),
                        window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false),
                    );
                }
            }
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                record_dropped_directories(window.app_handle(), paths);
                let paths = document_paths(
                    paths.iter().map(|p| p.to_string_lossy().into_owned()),
                    Path::new(""),
                );
                allow_documents(window.app_handle(), &paths);
            }
        })
        .run(tauri::generate_context!())
        .expect("failed to run README Viewer");
}
