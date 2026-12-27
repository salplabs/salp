//! Native menu construction and command dispatch.

use crate::error::AppError;

/// Native handles belong to the application, independently of frontend projections.
#[derive(Default)]
pub struct NativeMenuState {
    #[cfg(target_os = "macos")]
    tree: std::sync::Mutex<Option<NativeMenuTree>>,
}

#[cfg(target_os = "macos")]
struct NativeMenuTree {
    menu: tauri::menu::Menu<tauri::Wry>,
    groups: Vec<salp_protocol::NativeMenuGroup>,
}

#[cfg(target_os = "macos")]
use salp_protocol::NativeMenuEntry;
#[cfg(target_os = "macos")]
use salp_protocol::NativeMenuGroup;

#[cfg(target_os = "macos")]
fn native_icon_for(icon: Option<&str>) -> Option<tauri::menu::NativeIcon> {
    match icon {
        Some("i-lucide-camera") => Some(tauri::menu::NativeIcon::IconView),
        Some("i-lucide-folder") => Some(tauri::menu::NativeIcon::Folder),
        Some("i-lucide-refresh-cw") => Some(tauri::menu::NativeIcon::Refresh),
        Some("i-lucide-trash-2") => Some(tauri::menu::NativeIcon::TrashFull),
        Some("i-lucide-plus") => Some(tauri::menu::NativeIcon::Add),
        Some("i-lucide-minus") => Some(tauri::menu::NativeIcon::Remove),
        Some("i-lucide-share-2") => Some(tauri::menu::NativeIcon::Share),
        // Keep Settings text-only in the native menu. Apple's
        // `PreferencesGeneral` glyph renders as an oversized/system
        // utility icon here, unlike the compact Lucide icon used by the
        // browser menu.
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn build_entry<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    entry: NativeMenuEntry,
) -> tauri::Result<tauri::menu::MenuItemKind<R>> {
    use tauri::menu::{
        CheckMenuItemBuilder, IconMenuItemBuilder, MenuItemBuilder, PredefinedMenuItem,
    };
    match entry {
        NativeMenuEntry::Separator => Ok(tauri::menu::MenuItemKind::Predefined(
            tauri::menu::PredefinedMenuItem::separator(app)?,
        )),
        NativeMenuEntry::Action {
            id,
            title,
            icon,
            accelerator,
            enabled,
            checked,
        } => {
            let native_edit = match id.as_str() {
                "salp:native-edit:undo" => Some(PredefinedMenuItem::undo(app, Some(&title))?),
                "salp:native-edit:redo" => Some(PredefinedMenuItem::redo(app, Some(&title))?),
                "salp:native-edit:cut" => Some(PredefinedMenuItem::cut(app, Some(&title))?),
                "salp:native-edit:copy" => Some(PredefinedMenuItem::copy(app, Some(&title))?),
                "salp:native-edit:paste" => Some(PredefinedMenuItem::paste(app, Some(&title))?),
                "salp:native-edit:selectAll" => {
                    Some(PredefinedMenuItem::select_all(app, Some(&title))?)
                }
                _ => None,
            };
            if let Some(item) = native_edit {
                Ok(tauri::menu::MenuItemKind::Predefined(item))
            } else if let Some(checked) = checked {
                let mut item = CheckMenuItemBuilder::with_id(id, title)
                    .enabled(enabled)
                    .checked(checked);
                if let Some(accelerator) = accelerator {
                    item = item.accelerator(accelerator);
                }
                let item = item.build(app)?;
                Ok(tauri::menu::MenuItemKind::Check(item))
            } else if let Some(icon) = native_icon_for(icon.as_deref()) {
                let mut item = IconMenuItemBuilder::with_id(id, title)
                    .native_icon(icon)
                    .enabled(enabled);
                if let Some(accelerator) = accelerator {
                    item = item.accelerator(accelerator);
                }
                let item = item.build(app)?;
                Ok(tauri::menu::MenuItemKind::Icon(item))
            } else {
                let mut item = MenuItemBuilder::with_id(id, title).enabled(enabled);
                if let Some(accelerator) = accelerator {
                    item = item.accelerator(accelerator);
                }
                let item = item.build(app)?;
                Ok(tauri::menu::MenuItemKind::MenuItem(item))
            }
        }
        NativeMenuEntry::Submenu {
            label,
            icon,
            enabled,
            entries,
        } => {
            let child = build_submenu(app, label, icon, enabled, entries)?;
            Ok(tauri::menu::MenuItemKind::Submenu(child))
        }
    }
}

#[cfg(target_os = "macos")]
fn build_submenu<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    label: String,
    icon: Option<String>,
    enabled: bool,
    entries: Vec<NativeMenuEntry>,
) -> tauri::Result<tauri::menu::Submenu<R>> {
    let mut submenu = tauri::menu::SubmenuBuilder::new(app, label).enabled(enabled);
    if let Some(icon) = native_icon_for(icon.as_deref()) {
        submenu = submenu.submenu_native_icon(icon);
    }
    for entry in entries {
        submenu = submenu.item(&build_entry(app, entry)?);
    }
    submenu.build()
}

#[cfg(target_os = "macos")]
pub(crate) fn initial_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::Manager;
    let menu = build_native_menu(app, Vec::new())?;
    // The first frontend projection can patch this tree in place, preserving
    // the application menu and its Services responder.
    *app.state::<NativeMenuState>()
        .tree
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(NativeMenuTree {
        menu: menu.clone(),
        groups: Vec::new(),
    });
    Ok(menu)
}

#[cfg(target_os = "macos")]
fn build_native_menu<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    groups: Vec<NativeMenuGroup>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

    let application_menu = SubmenuBuilder::new(app, "Salp IDE")
        .item(&MenuItemBuilder::with_id("salp:about", "About Salp IDE").build(app)?)
        .separator()
        .item(&PredefinedMenuItem::services(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .item(&PredefinedMenuItem::hide_others(app, None)?)
        .item(&PredefinedMenuItem::show_all(app, None)?)
        .separator()
        // The predefined macOS quit item terminates the process without
        // delivering Tauri's cancellable close/exit events. Route it through
        // the same frontend save/discard guard as window closure.
        .item(
            &MenuItemBuilder::with_id("salp:quit", "Quit Salp IDE")
                .accelerator("CmdOrCtrl+Q")
                .build(app)?,
        )
        .build()?;

    let mut menu = MenuBuilder::new(app).item(&application_menu);
    for group in groups.into_iter().filter(|group| !group.entries.is_empty()) {
        let submenu = build_submenu(app, group.label, None, true, group.entries)?;
        menu = menu.item(&submenu);
    }
    menu.build()
}

/// Patch leaves and submenus in place. Replacing the NSMenu on capability or
/// selection changes closes open menus and flashes the entire macOS menu bar.
#[cfg(target_os = "macos")]
fn patch_entry(
    app: &tauri::AppHandle,
    item: &tauri::menu::MenuItemKind<tauri::Wry>,
    previous: &NativeMenuEntry,
    next: &NativeMenuEntry,
) -> tauri::Result<bool> {
    use tauri::menu::MenuItemKind;
    match (previous, next) {
        (NativeMenuEntry::Separator, NativeMenuEntry::Separator) => Ok(true),
        (
            NativeMenuEntry::Submenu {
                label: old_label,
                icon: old_icon,
                enabled: old_enabled,
                entries: old_entries,
            },
            NativeMenuEntry::Submenu {
                label,
                icon,
                enabled,
                entries,
            },
        ) if old_icon == icon => {
            let MenuItemKind::Submenu(submenu) = item else {
                return Ok(false);
            };
            if old_label != label {
                submenu.set_text(label)?;
            }
            if old_enabled != enabled {
                submenu.set_enabled(*enabled)?;
            }
            patch_entries(app, submenu, old_entries, entries)?;
            Ok(true)
        }
        (
            NativeMenuEntry::Action {
                id: old_id,
                title: old_title,
                icon: old_icon,
                accelerator: old_accelerator,
                enabled: old_enabled,
                checked: old_checked,
            },
            NativeMenuEntry::Action {
                id,
                title,
                icon,
                accelerator,
                enabled,
                checked,
            },
        ) if old_id == id => {
            match item {
                MenuItemKind::MenuItem(item)
                    if checked.is_none()
                        && native_icon_for(icon.as_deref()).is_none()
                        && !id.starts_with("salp:native-edit:") =>
                {
                    if old_title != title {
                        item.set_text(title)?;
                    }
                    if old_enabled != enabled {
                        item.set_enabled(*enabled)?;
                    }
                    if old_accelerator != accelerator {
                        item.set_accelerator(accelerator.as_deref())?;
                    }
                }
                MenuItemKind::Check(item) if checked.is_some() => {
                    if old_title != title {
                        item.set_text(title)?;
                    }
                    if old_enabled != enabled {
                        item.set_enabled(*enabled)?;
                    }
                    if old_checked != checked {
                        item.set_checked(checked.unwrap_or(false))?;
                    }
                    if old_accelerator != accelerator {
                        item.set_accelerator(accelerator.as_deref())?;
                    }
                }
                MenuItemKind::Icon(item)
                    if checked.is_none() && native_icon_for(icon.as_deref()).is_some() =>
                {
                    if old_title != title {
                        item.set_text(title)?;
                    }
                    if old_enabled != enabled {
                        item.set_enabled(*enabled)?;
                    }
                    if old_icon != icon {
                        item.set_native_icon(native_icon_for(icon.as_deref()))?;
                    }
                    if old_accelerator != accelerator {
                        item.set_accelerator(accelerator.as_deref())?;
                    }
                }
                MenuItemKind::Predefined(item) if id.starts_with("salp:native-edit:") => {
                    if old_title != title {
                        item.set_text(title)?;
                    }
                }
                _ => return Ok(false),
            }
            Ok(true)
        }
        _ => Ok(false),
    }
}

#[cfg(target_os = "macos")]
fn patch_entries(
    app: &tauri::AppHandle,
    submenu: &tauri::menu::Submenu<tauri::Wry>,
    previous: &[NativeMenuEntry],
    next: &[NativeMenuEntry],
) -> tauri::Result<()> {
    let items = submenu.items()?;
    for (index, entry) in next.iter().enumerate() {
        if let (Some(item), Some(old)) = (items.get(index), previous.get(index)) {
            if patch_entry(app, item, old, entry)? {
                continue;
            }
        }
        // Build first: a failed replacement leaves the existing action intact.
        let replacement = build_entry(app, entry.clone())?;
        if index < items.len() {
            submenu.remove_at(index)?;
        }
        submenu.insert(&replacement, index)?;
    }
    for index in (next.len()..items.len()).rev() {
        submenu.remove_at(index)?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn patch_groups(
    app: &tauri::AppHandle,
    tree: &NativeMenuTree,
    next: &[NativeMenuGroup],
) -> tauri::Result<()> {
    let items = tree.menu.items()?;
    // The application menu at index zero retains its Services and responder identity.
    for (index, group) in next.iter().enumerate() {
        if let (Some(tauri::menu::MenuItemKind::Submenu(submenu)), Some(old)) =
            (items.get(index + 1), tree.groups.get(index))
        {
            if old.label != group.label {
                submenu.set_text(&group.label)?;
            }
            patch_entries(app, submenu, &old.entries, &group.entries)?;
        } else {
            let submenu =
                build_submenu(app, group.label.clone(), None, true, group.entries.clone())?;
            tree.menu.insert(&submenu, index + 1)?;
        }
    }
    for index in ((next.len() + 1)..items.len()).rev() {
        tree.menu.remove_at(index)?;
    }
    Ok(())
}

#[tauri::command]
pub fn update_native_menu(
    app: tauri::AppHandle,
    state: tauri::State<'_, NativeMenuState>,
    request: crate::request::TypedRequest<salp_protocol::NativeMenuUpdateRequest>,
) -> Result<(), AppError> {
    let crate::request::TypedRequest(salp_protocol::NativeMenuUpdateRequest { groups }) = request;
    #[cfg(target_os = "macos")]
    {
        let groups: Vec<_> = groups
            .into_iter()
            .filter(|group| !group.entries.is_empty())
            .collect();
        let mut state = state.tree.lock().map_err(AppError::from_display)?;
        if let Some(tree) = state.as_mut() {
            if let Err(error) = patch_groups(&app, tree, &groups) {
                // A partial native failure cannot certify the requested snapshot.
                *state = None;
                return Err(AppError::from_display(error));
            }
            tree.groups = groups;
        } else {
            let menu = build_native_menu(&app, groups.clone()).map_err(AppError::from_display)?;
            app.set_menu(menu.clone()).map_err(AppError::from_display)?;
            *state = Some(NativeMenuTree { menu, groups });
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, state, groups);
    Ok(())
}
