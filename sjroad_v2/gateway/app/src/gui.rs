//! The window, styled like the AcciSense dashboard: a status banner, the setup steps (with what to do when one needs
//! a person), the cameras and their scanners, the far-camera instructions and the log.

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use eframe::egui::{self, Color32, CornerRadius, Margin, RichText, Stroke, Vec2};

use crate::core::{open_url, run, Hub, St, Shared, ADDRESS, SUPABASE, SYNC, TS_INSTALL};

const DASHBOARD: &str = "https://accisense.vercel.app";
const RELAY_DMG: &str = "https://github.com/accisenseagai/Accisense/releases/download/mac-relay-latest/AcciSense-Relay.dmg";
const LOGO: &[u8] = include_bytes!("../../../../FrontEnd (sjroad_v2)/src/assets/accisense-logo-cropped.png");
const ICON: &[u8] = include_bytes!("../../../../FrontEnd (sjroad_v2)/src/assets/icon-512.png");

// the dashboard's palette
const PAGE: Color32 = Color32::from_rgb(0xED, 0xF2, 0xEF);
const CARD: Color32 = Color32::WHITE;
const INK: Color32 = Color32::from_rgb(0x16, 0x1B, 0x18);
const MUTED: Color32 = Color32::from_rgb(0x5F, 0x6B, 0x64);
const LIME: Color32 = Color32::from_rgb(0xD9, 0xFA, 0x57);
const LIME_INK: Color32 = Color32::from_rgb(0x1D, 0x26, 0x06);
const TILE: Color32 = Color32::from_rgb(0x1F, 0x24, 0x21);
const GOOD: Color32 = Color32::from_rgb(0x22, 0xA0, 0x5A);
const BUSY: Color32 = Color32::from_rgb(0x3C, 0x82, 0xDC);
const WARN: Color32 = Color32::from_rgb(0xE1, 0x96, 0x14);
const BAD: Color32 = Color32::from_rgb(0xD2, 0x3C, 0x32);
const LINE: Color32 = Color32::from_rgb(0xDD, 0xE4, 0xE0);

pub struct App {
    hub: Shared,
    url: String,
    key: String,
    show_log: bool,
    logo: Option<egui::TextureHandle>,
}

fn decode(png: &[u8]) -> Option<(Vec<u8>, u32, u32)> {
    let img = image::load_from_memory(png).ok()?.to_rgba8();
    let (w, h) = img.dimensions();
    Some((img.into_raw(), w, h))
}

fn start(hub: &Shared) {
    let hub = Arc::clone(hub);
    thread::spawn(move || run(hub, false, false));
}

pub fn launch(hub: Shared) -> eframe::Result {
    start(&hub);
    let mut viewport = egui::ViewportBuilder::default()
        .with_title("AcciSense Camera Gateway")
        .with_inner_size([820.0, 780.0])
        .with_min_inner_size([600.0, 520.0]);
    if let Some((rgba, width, height)) = decode(ICON) {
        viewport = viewport.with_icon(Arc::new(egui::IconData { rgba, width, height }));
    }
    let options = eframe::NativeOptions { viewport, ..Default::default() };
    eframe::run_native("AcciSense Camera Gateway", options, Box::new(|cc| {
        style(&cc.egui_ctx);
        let logo = decode(LOGO).map(|(rgba, w, h)| {
            cc.egui_ctx.load_texture("logo", egui::ColorImage::from_rgba_unmultiplied([w as usize, h as usize], &rgba), egui::TextureOptions::LINEAR)
        });
        Ok(Box::new(App { hub, url: String::new(), key: String::new(), show_log: false, logo }))
    }))
}

fn style(ctx: &egui::Context) {
    let mut v = egui::Visuals::light();
    v.panel_fill = PAGE;
    v.window_fill = CARD;
    v.extreme_bg_color = Color32::from_rgb(0xF6, 0xF8, 0xF7); // text fields
    v.override_text_color = Some(INK);
    v.hyperlink_color = BUSY;
    v.selection.bg_fill = LIME;
    v.selection.stroke = Stroke::new(1.0_f32, LIME_INK);
    for w in [&mut v.widgets.inactive, &mut v.widgets.hovered, &mut v.widgets.active, &mut v.widgets.noninteractive] {
        w.corner_radius = CornerRadius::same(10);
    }
    v.widgets.inactive.weak_bg_fill = PAGE;
    v.widgets.inactive.bg_stroke = Stroke::new(1.0_f32, LINE);
    v.widgets.hovered.weak_bg_fill = Color32::from_rgb(0xE3, 0xEA, 0xE6);
    v.widgets.noninteractive.bg_stroke = Stroke::new(1.0_f32, LINE);
    ctx.set_visuals(v);
    ctx.style_mut(|s| {
        s.spacing.item_spacing = Vec2::new(8.0, 8.0);
        s.spacing.button_padding = Vec2::new(14.0, 7.0);
        for (style, size) in [(egui::TextStyle::Heading, 22.0), (egui::TextStyle::Body, 14.0), (egui::TextStyle::Button, 14.0), (egui::TextStyle::Small, 12.0), (egui::TextStyle::Monospace, 12.5)] {
            if let Some(font) = s.text_styles.get_mut(&style) {
                font.size = size;
            }
        }
    });
}

fn color(state: St) -> Color32 {
    match state {
        St::Done => GOOD,
        St::Busy => BUSY,
        St::Failed => BAD,
        St::Action => WARN,
        St::Waiting => Color32::from_gray(170),
    }
}

fn card<R>(ui: &mut egui::Ui, add: impl FnOnce(&mut egui::Ui) -> R) -> R {
    egui::Frame::new()
        .fill(CARD)
        .stroke(Stroke::new(1.0_f32, LINE))
        .corner_radius(CornerRadius::same(16))
        .inner_margin(Margin::same(18))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add(ui)
        })
        .inner
}

fn primary(ui: &mut egui::Ui, text: &str) -> egui::Response {
    ui.add(egui::Button::new(RichText::new(text).color(LIME_INK).strong()).fill(LIME).stroke(Stroke::NONE).corner_radius(CornerRadius::same(255)))
}

fn secondary(ui: &mut egui::Ui, text: &str) -> egui::Response {
    ui.add(egui::Button::new(RichText::new(text).color(INK)).fill(PAGE).stroke(Stroke::new(1.0_f32, LINE)).corner_radius(CornerRadius::same(255)))
}

fn pill(ui: &mut egui::Ui, text: &str, c: Color32) {
    egui::Frame::new()
        .fill(c.gamma_multiply(0.14))
        .corner_radius(CornerRadius::same(255))
        .inner_margin(Margin::symmetric(10, 3))
        .show(ui, |ui| {
            ui.label(RichText::new(text).color(c).strong().size(12.0));
        });
}

/// A round status mark: a check when done, "!" when it needs the person or failed, a spinner while busy.
fn mark(ui: &mut egui::Ui, state: St, number: usize) {
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(26.0), egui::Sense::hover());
    let p = ui.painter();
    let c = rect.center();
    match state {
        St::Busy => {
            egui::Spinner::new().size(18.0).color(BUSY).paint_at(ui, rect.shrink(4.0));
        }
        St::Done => {
            p.circle_filled(c, 12.0, GOOD);
            let s = Stroke::new(2.2_f32, Color32::WHITE);
            p.line_segment([c + Vec2::new(-5.0, 0.0), c + Vec2::new(-1.5, 3.5)], s);
            p.line_segment([c + Vec2::new(-1.5, 3.5), c + Vec2::new(5.5, -4.0)], s);
        }
        St::Action | St::Failed => {
            p.circle_filled(c, 12.0, color(state));
            p.text(c, egui::Align2::CENTER_CENTER, "!", egui::FontId::proportional(15.0), Color32::WHITE);
        }
        St::Waiting => {
            p.circle_filled(c, 12.0, PAGE);
            p.circle_stroke(c, 12.0, Stroke::new(1.0_f32, LINE));
            p.text(c, egui::Align2::CENTER_CENTER, number.to_string(), egui::FontId::proportional(12.0), MUTED);
        }
    }
}

/// One line for the banner: what the gateway is doing, or what it needs.
fn banner(h: &Hub) -> (String, String, Color32) {
    if let Some(error) = &h.stopped {
        return ("Stopped".into(), error.clone(), BAD);
    }
    if let Some(s) = h.steps.iter().find(|s| s.state == St::Action) {
        return (format!("Needs you: {}", s.title), "Follow the highlighted step below.".into(), WARN);
    }
    if let Some(s) = h.steps.iter().find(|s| s.state == St::Failed) {
        return (format!("Problem: {}", s.title), s.detail.clone(), BAD);
    }
    if h.steps[SYNC].state != St::Done {
        return ("Setting up...".into(), "This takes a few seconds.".into(), BUSY);
    }
    let with_rtsp: Vec<_> = h.cams.iter().filter(|c| c.video != "no RTSP address").collect();
    let live = with_rtsp.iter().filter(|c| c.video == "live").count();
    let scanning = with_rtsp.iter().filter(|c| c.scanner.starts_with("scanning")).count();
    if with_rtsp.is_empty() {
        return ("Running".into(), "No camera has an RTSP address yet: add one in the dashboard (Footage > camera settings).".into(), GOOD);
    }
    let color = if live == with_rtsp.len() { GOOD } else { WARN };
    (format!("Streaming {live} of {} cameras", with_rtsp.len()), format!("{scanning} scanned for accidents live. Keep this window open."), color)
}

impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _: &mut eframe::Frame) {
        ctx.request_repaint_after(Duration::from_millis(500)); // the worker thread changes what is shown
        let hub = Arc::clone(&self.hub);
        let mut h = hub.lock().unwrap();
        let mut retry = false;

        egui::CentralPanel::default().frame(egui::Frame::new().fill(PAGE).inner_margin(Margin::same(20))).show(ctx, |ui| {
            egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                // header
                ui.horizontal(|ui| {
                    if let Some(logo) = &self.logo {
                        egui::Frame::new().fill(TILE).corner_radius(CornerRadius::same(12)).inner_margin(Margin::same(7)).show(ui, |ui| {
                            ui.add(egui::Image::new(logo).fit_to_exact_size(Vec2::new(34.0, 34.0)));
                        });
                    }
                    ui.vertical(|ui| {
                        ui.label(RichText::new("AcciSense Camera Gateway").heading().strong());
                        ui.label(RichText::new("Every second seen, every life matters.").color(MUTED).size(12.0));
                    });
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if primary(ui, "Open dashboard").clicked() {
                            open_url(DASHBOARD);
                        }
                    });
                });
                ui.add_space(10.0);

                // status banner
                let (title, detail, c) = banner(&h);
                egui::Frame::new().fill(c.gamma_multiply(0.13)).corner_radius(CornerRadius::same(16)).inner_margin(Margin::same(16)).show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    ui.horizontal(|ui| {
                        let (rect, _) = ui.allocate_exact_size(Vec2::splat(14.0), egui::Sense::hover());
                        ui.painter().circle_filled(rect.center(), 6.0, c);
                        ui.vertical(|ui| {
                            ui.label(RichText::new(&title).strong().size(16.0));
                            ui.label(RichText::new(&detail).color(MUTED));
                        });
                        if h.stopped.is_some() {
                            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                if primary(ui, "Retry").clicked() {
                                    h.stopped = None;
                                    retry = true;
                                }
                            });
                        }
                    });
                });
                ui.add_space(10.0);

                // setup steps
                // all green: one line, so the cameras stay in view; anything to do: open
                let all_done = h.steps.iter().all(|s| s.state == St::Done);
                card(ui, |ui| {
                    let title = if all_done { "Setup  ·  all steps done".to_string() } else { "Setup".to_string() };
                    egui::CollapsingHeader::new(RichText::new(title).strong().size(15.0)).id_salt(("setup", all_done)).default_open(!all_done).show(ui, |ui| {
                    let n = h.steps.len();
                    for i in 0..n {
                        let (title, state, detail, link) = {
                            let s = &h.steps[i];
                            (s.title, s.state, s.detail.clone(), s.link.clone())
                        };
                        let highlight = matches!(state, St::Action | St::Failed);
                        let frame = if highlight {
                            egui::Frame::new().fill(color(state).gamma_multiply(0.09)).corner_radius(CornerRadius::same(12)).inner_margin(Margin::same(10))
                        } else {
                            egui::Frame::new().inner_margin(Margin::symmetric(10, 4))
                        };
                        frame.show(ui, |ui| {
                            ui.set_width(ui.available_width());
                            ui.horizontal_top(|ui| {
                                mark(ui, state, i + 1);
                                ui.vertical(|ui| {
                                    ui.label(RichText::new(title).strong());
                                    if !detail.is_empty() {
                                        let text = RichText::new(&detail).size(12.5);
                                        ui.label(if highlight { text.color(INK) } else { text.color(MUTED) });
                                    }
                                    ui.horizontal_wrapped(|ui| {
                                        if let Some((button, url)) = &link {
                                            if primary(ui, button).clicked() {
                                                open_url(url);
                                            }
                                        }
                                        if i == TS_INSTALL && state == St::Action && secondary(ui, "Install Tailscale").clicked() {
                                            h.install_tailscale = true;
                                        }
                                        if i == ADDRESS && !h.public_url.is_empty() && secondary(ui, "Copy address").clicked() {
                                            ui.ctx().copy_text(h.public_url.clone());
                                        }
                                    });
                                    if i == SUPABASE {
                                        if let Some(message) = h.need_key.clone() {
                                            ui.label(RichText::new(message).size(12.5));
                                            egui::Grid::new("key").num_columns(2).spacing([10.0, 8.0]).show(ui, |ui| {
                                                ui.label("Supabase URL");
                                                ui.add(egui::TextEdit::singleline(&mut self.url).hint_text("https://<project>.supabase.co").desired_width(400.0));
                                                ui.end_row();
                                                ui.label("Service key");
                                                ui.add(egui::TextEdit::singleline(&mut self.key).password(true).desired_width(400.0));
                                                ui.end_row();
                                            });
                                            let ready = self.url.trim().starts_with("https://") && !self.key.trim().is_empty();
                                            if ui.add_enabled(ready, egui::Button::new(RichText::new("Connect").color(LIME_INK).strong()).fill(LIME).corner_radius(CornerRadius::same(255))).clicked() {
                                                h.key_reply = Some((self.url.trim().to_string(), std::mem::take(&mut self.key)));
                                            }
                                        }
                                    }
                                });
                            });
                        });
                    }
                    });
                });
                ui.add_space(10.0);

                // cameras
                card(ui, |ui| {
                    ui.label(RichText::new("Cameras").strong().size(15.0));
                    if h.cams.is_empty() {
                        ui.label(RichText::new("They appear after the first sync.").color(MUTED));
                    }
                    let cams = h.cams.clone();
                    for cam in &cams {
                        egui::Frame::new().fill(PAGE).corner_radius(CornerRadius::same(12)).inner_margin(Margin::same(12)).show(ui, |ui| {
                            ui.set_width(ui.available_width());
                            ui.horizontal(|ui| {
                                ui.vertical(|ui| {
                                    ui.label(RichText::new(format!("{}  ·  {}", cam.id, cam.name)).strong());
                                    let detail = if cam.video == "no RTSP address" {
                                        "No RTSP address: add one in Footage > camera settings".to_string()
                                    } else if cam.last_alert.is_empty() {
                                        format!("Scanner: {}", cam.scanner)
                                    } else {
                                        format!("Scanner: {}  ·  last alert {}", cam.scanner, cam.last_alert)
                                    };
                                    ui.label(RichText::new(detail).color(MUTED).size(12.5));
                                });
                                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                    if cam.video != "no RTSP address" {
                                        let mut on = !h.scan_off.contains(&cam.id);
                                        if ui.checkbox(&mut on, "Scan").changed() {
                                            if on { h.scan_off.remove(&cam.id); } else { h.scan_off.insert(cam.id.clone()); }
                                        }
                                        if cam.scanner.starts_with("scanning") {
                                            pill(ui, "AI scanning", GOOD);
                                        }
                                    }
                                    let c = match cam.video.as_str() { "live" => GOOD, "offline" => BAD, _ => MUTED };
                                    pill(ui, if cam.video == "no RTSP address" { "not set up" } else { &cam.video }, c);
                                });
                            });
                        });
                    }
                });
                ui.add_space(10.0);

                // a camera at another place
                card(ui, |ui| {
                    egui::CollapsingHeader::new(RichText::new("Camera at another place (a teammate's Mac)").strong().size(15.0)).show(ui, |ui| {
                        for (n, text) in [
                            "Invite your teammate's email to this tailnet in the Tailscale admin page (Users > Invite).",
                            "Send them the Mac app (AcciSense-Relay.dmg). It walks them through Tailscale and asks for the camera's RTSP address.",
                            "When the camera connects, they send you an address like rtsp://100.x.x.x:8554/camera-xxxx.",
                            "Paste it as the camera's RTSP address in the dashboard (Footage > camera settings). This window then streams and scans it.",
                        ].iter().enumerate() {
                            ui.horizontal_top(|ui| {
                                ui.label(RichText::new(format!("{}.", n + 1)).strong().color(MUTED));
                                ui.label(RichText::new(*text).size(13.0));
                            });
                        }
                        ui.horizontal_wrapped(|ui| {
                            if primary(ui, "Copy Mac app download link").clicked() {
                                ui.ctx().copy_text(RELAY_DMG.to_string());
                            }
                            if secondary(ui, "Invite in Tailscale").clicked() {
                                open_url("https://login.tailscale.com/admin/users");
                            }
                            if secondary(ui, "Open Footage").clicked() {
                                open_url(&format!("{DASHBOARD}/#footage"));
                            }
                        });
                    });
                });
                ui.add_space(10.0);

                // log
                card(ui, |ui| {
                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Log").strong().size(15.0));
                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                            if secondary(ui, "Open folder").clicked() {
                                open_url(&h.base.to_string_lossy());
                            }
                            if secondary(ui, if self.show_log { "Hide" } else { "Show" }).clicked() {
                                self.show_log = !self.show_log;
                            }
                        });
                    });
                    if self.show_log {
                        let text = h.log.iter().rev().take(200).cloned().collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
                        egui::Frame::new().fill(PAGE).corner_radius(CornerRadius::same(10)).inner_margin(Margin::same(10)).show(ui, |ui| {
                            egui::ScrollArea::vertical().id_salt("log").max_height(240.0).stick_to_bottom(true).show(ui, |ui| {
                                ui.add(egui::Label::new(RichText::new(text).monospace().size(11.5).color(INK)).wrap());
                            });
                        });
                    }
                });
            });
        });
        drop(h);
        if retry {
            start(&self.hub);
        }
    }
}
