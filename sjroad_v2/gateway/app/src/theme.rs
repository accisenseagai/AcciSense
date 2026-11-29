//! The AcciSense look for both windows (gateway and relay): the dashboard's light and dark palettes, a
//! System / Light / Dark switch remembered in a small file, and the shared card, button and pill widgets.

use std::fs;
use std::path::Path;

use eframe::egui::{self, Color32, CornerRadius, Margin, RichText, Stroke, Theme, ThemePreference, Vec2};

pub struct Pal {
    pub page: Color32,
    pub card: Color32,
    pub field: Color32,
    pub ink: Color32,
    pub muted: Color32,
    pub line: Color32,
    pub lime: Color32,
    pub lime_ink: Color32,
    pub tile: Color32,
    pub good: Color32,
    pub busy: Color32,
    pub warn: Color32,
    pub bad: Color32,
}

const fn hex(v: u32) -> Color32 {
    Color32::from_rgb((v >> 16) as u8, (v >> 8) as u8, v as u8)
}

// the dashboard's light theme (clean.css) and dark theme (app.css)
pub const LIGHT: Pal = Pal {
    page: hex(0xEDF2EF), card: hex(0xFFFFFF), field: hex(0xF4F8F6), ink: hex(0x10201A), muted: hex(0x4F635C), line: hex(0xE2EAE6),
    lime: hex(0xD9FA57), lime_ink: hex(0x1D2606), tile: hex(0x1F2421), good: hex(0x15965F), busy: hex(0x3C82DC), warn: hex(0xC98A2F), bad: hex(0xD9534F),
};
pub const DARK: Pal = Pal {
    page: hex(0x0C171B), card: hex(0x132328), field: hex(0x172A30), ink: hex(0xE8F1EF), muted: hex(0xA1B1AF), line: hex(0x293B40),
    lime: hex(0xD9FA57), lime_ink: hex(0x1A2B27), tile: hex(0x1F2421), good: hex(0x3DDC84), busy: hex(0x6AA8F0), warn: hex(0xF0B54A), bad: hex(0xF06B63),
};

pub fn pal(ctx: &egui::Context) -> &'static Pal {
    if ctx.theme() == Theme::Dark { &DARK } else { &LIGHT }
}

fn visuals(p: &Pal, dark: bool) -> egui::Visuals {
    let mut v = if dark { egui::Visuals::dark() } else { egui::Visuals::light() };
    v.panel_fill = p.page;
    v.window_fill = p.card;
    v.extreme_bg_color = p.field; // text fields
    v.faint_bg_color = p.field;
    v.override_text_color = Some(p.ink);
    v.hyperlink_color = p.busy;
    v.selection.bg_fill = p.lime.gamma_multiply(if dark { 0.35 } else { 1.0 });
    v.selection.stroke = Stroke::new(1.0_f32, p.lime_ink);
    for w in [&mut v.widgets.inactive, &mut v.widgets.hovered, &mut v.widgets.active, &mut v.widgets.noninteractive, &mut v.widgets.open] {
        w.corner_radius = CornerRadius::same(10);
    }
    v.widgets.inactive.weak_bg_fill = p.field;
    v.widgets.inactive.bg_fill = p.field;
    v.widgets.inactive.bg_stroke = Stroke::new(1.0_f32, p.line);
    v.widgets.inactive.fg_stroke = Stroke::new(1.0_f32, p.ink);
    v.widgets.hovered.weak_bg_fill = p.line;
    v.widgets.hovered.bg_fill = p.line;
    v.widgets.hovered.fg_stroke = Stroke::new(1.5_f32, p.ink);
    v.widgets.noninteractive.bg_stroke = Stroke::new(1.0_f32, p.line);
    v.widgets.noninteractive.fg_stroke = Stroke::new(1.0_f32, p.ink);
    v
}

/// Both palettes, the text sizes, and the theme saved in `file` (System when there is none).
pub fn install(ctx: &egui::Context, file: &Path) {
    ctx.set_visuals_of(Theme::Light, visuals(&LIGHT, false));
    ctx.set_visuals_of(Theme::Dark, visuals(&DARK, true));
    ctx.all_styles_mut(|s| {
        s.spacing.item_spacing = Vec2::new(8.0, 8.0);
        s.spacing.button_padding = Vec2::new(14.0, 7.0);
        for (style, size) in [(egui::TextStyle::Heading, 22.0_f32), (egui::TextStyle::Body, 14.0), (egui::TextStyle::Button, 14.0), (egui::TextStyle::Small, 12.0), (egui::TextStyle::Monospace, 12.5)] {
            if let Some(font) = s.text_styles.get_mut(&style) {
                font.size = size;
            }
        }
    });
    let saved = fs::read_to_string(file).unwrap_or_default();
    ctx.set_theme(match saved.trim() {
        "light" => ThemePreference::Light,
        "dark" => ThemePreference::Dark,
        _ => ThemePreference::System,
    });
}

/// System / Light / Dark, like the dashboard's switch; the choice is saved in `file`.
pub fn switch(ui: &mut egui::Ui, file: &Path) {
    let p = pal(ui.ctx());
    let current = ui.ctx().options(|o| o.theme_preference);
    egui::Frame::new().fill(p.field).stroke(Stroke::new(1.0_f32, p.line)).corner_radius(CornerRadius::same(255)).inner_margin(Margin::same(3)).show(ui, |ui| {
        // left to right even inside a right-aligned header
        ui.with_layout(egui::Layout::left_to_right(egui::Align::Center), |ui| {
        ui.spacing_mut().item_spacing.x = 2.0;
        for (pref, label, word) in [(ThemePreference::System, "System", "system"), (ThemePreference::Light, "Light", "light"), (ThemePreference::Dark, "Dark", "dark")] {
            let on = current == pref;
            let text = RichText::new(label).size(12.5).color(if on { p.lime_ink } else { p.muted });
            let button = egui::Button::new(text).fill(if on { p.lime } else { Color32::TRANSPARENT }).stroke(Stroke::NONE).corner_radius(CornerRadius::same(255));
            if ui.add(button).on_hover_text(format!("{label} theme")).clicked() && !on {
                ui.ctx().set_theme(pref);
                let _ = fs::write(file, word);
            }
        }
        });
    });
}

pub fn card<R>(ui: &mut egui::Ui, add: impl FnOnce(&mut egui::Ui) -> R) -> R {
    let p = pal(ui.ctx());
    egui::Frame::new()
        .fill(p.card)
        .stroke(Stroke::new(1.0_f32, p.line))
        .corner_radius(CornerRadius::same(16))
        .inner_margin(Margin::same(18))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add(ui)
        })
        .inner
}

pub fn primary(ui: &mut egui::Ui, text: &str) -> egui::Response {
    let p = pal(ui.ctx());
    ui.add(egui::Button::new(RichText::new(text).color(p.lime_ink).strong()).fill(p.lime).stroke(Stroke::NONE).corner_radius(CornerRadius::same(255)))
}

pub fn primary_enabled(ui: &mut egui::Ui, enabled: bool, text: &str) -> egui::Response {
    let p = pal(ui.ctx());
    ui.add_enabled(enabled, egui::Button::new(RichText::new(text).color(p.lime_ink).strong()).fill(p.lime).stroke(Stroke::NONE).corner_radius(CornerRadius::same(255)))
}

pub fn secondary(ui: &mut egui::Ui, text: &str) -> egui::Response {
    let p = pal(ui.ctx());
    ui.add(egui::Button::new(RichText::new(text).color(p.ink)).fill(p.field).stroke(Stroke::new(1.0_f32, p.line)).corner_radius(CornerRadius::same(255)))
}

#[allow(dead_code)] // the relay window has no pills
pub fn pill(ui: &mut egui::Ui, text: &str, c: Color32) {
    egui::Frame::new()
        .fill(c.gamma_multiply(0.16))
        .corner_radius(CornerRadius::same(255))
        .inner_margin(Margin::symmetric(10, 3))
        .show(ui, |ui| {
            ui.label(RichText::new(text).color(c).strong().size(12.0));
        });
}

/// A coloured banner: dot, bold title, muted detail.
pub fn banner(ui: &mut egui::Ui, title: &str, detail: &str, c: Color32, add: impl FnOnce(&mut egui::Ui)) {
    let p = pal(ui.ctx());
    egui::Frame::new().fill(c.gamma_multiply(0.15)).corner_radius(CornerRadius::same(16)).inner_margin(Margin::same(16)).show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.horizontal(|ui| {
            let (rect, _) = ui.allocate_exact_size(Vec2::splat(14.0), egui::Sense::hover());
            ui.painter().circle_filled(rect.center(), 6.0, c);
            ui.vertical(|ui| {
                ui.label(RichText::new(title).strong().size(16.0));
                ui.label(RichText::new(detail).color(p.muted));
            });
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), add);
        });
    });
}

/// The header: logo on its dark tile, title and tagline, then whatever `right` adds on the right.
pub fn header(ui: &mut egui::Ui, logo: Option<&egui::TextureHandle>, title: &str, right: impl FnOnce(&mut egui::Ui)) {
    let p = pal(ui.ctx());
    ui.horizontal(|ui| {
        if let Some(logo) = logo {
            egui::Frame::new().fill(p.tile).corner_radius(CornerRadius::same(12)).inner_margin(Margin::same(7)).show(ui, |ui| {
                ui.add(egui::Image::new(logo).fit_to_exact_size(Vec2::new(34.0, 34.0)));
            });
        }
        ui.vertical(|ui| {
            ui.label(RichText::new(title).heading().strong());
            ui.label(RichText::new("Every second seen, every life matters.").color(p.muted).size(12.0));
        });
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), right);
    });
}

pub fn decode(png: &[u8]) -> Option<(Vec<u8>, u32, u32)> {
    let img = image::load_from_memory(png).ok()?.to_rgba8();
    let (w, h) = img.dimensions();
    Some((img.into_raw(), w, h))
}

pub const LOGO: &[u8] = include_bytes!("../../../../FrontEnd (sjroad_v2)/src/assets/accisense-logo-cropped.png");
pub const ICON: &[u8] = include_bytes!("../../../../FrontEnd (sjroad_v2)/src/assets/icon-512.png");

pub fn logo_texture(ctx: &egui::Context) -> Option<egui::TextureHandle> {
    decode(LOGO).map(|(rgba, w, h)| ctx.load_texture("logo", egui::ColorImage::from_rgba_unmultiplied([w as usize, h as usize], &rgba), egui::TextureOptions::LINEAR))
}

pub fn window_icon() -> Option<std::sync::Arc<egui::IconData>> {
    decode(ICON).map(|(rgba, width, height)| std::sync::Arc::new(egui::IconData { rgba, width, height }))
}
