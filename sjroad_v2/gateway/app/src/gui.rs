//! The window, styled like the AcciSense dashboard (light or dark): a status banner, the setup steps (with what to
//! do when one needs a person), the cameras and their scanners, the far-camera instructions and the log.

use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use eframe::egui::{self, Color32, CornerRadius, Margin, RichText, Stroke, Vec2};

use crate::core::{base_dir, open_url, run, Hub, St, Shared, ADDRESS, SUPABASE, SYNC, TS_INSTALL};
use crate::theme::{self, card, pal, pill, primary, primary_enabled, secondary, Pal};

const DASHBOARD: &str = "https://accisense.vercel.app";
const RELAY_DMG: &str = "https://github.com/accisenseagai/Accisense/releases/download/mac-relay-latest/AcciSense-Relay.dmg";
const RELAY_WIN: &str = "https://accisense.vercel.app/downloads/AcciSense-Relay-Windows.zip";

pub struct App {
    hub: Shared,
    url: String,
    key: String,
    show_log: bool,
    logo: Option<egui::TextureHandle>,
    theme_file: PathBuf,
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
    if let Some(icon) = theme::window_icon() {
        viewport = viewport.with_icon(icon);
    }
    let options = eframe::NativeOptions { viewport, ..Default::default() };
    eframe::run_native("AcciSense Camera Gateway", options, Box::new(|cc| {
        let theme_file = base_dir().join("theme.txt");
        theme::install(&cc.egui_ctx, &theme_file);
        let logo = theme::logo_texture(&cc.egui_ctx);
        Ok(Box::new(App { hub, url: String::new(), key: String::new(), show_log: false, logo, theme_file }))
    }))
}

fn color(p: &Pal, state: St) -> Color32 {
    match state {
        St::Done => p.good,
        St::Busy => p.busy,
        St::Failed => p.bad,
        St::Action => p.warn,
        St::Waiting => p.muted,
    }
}

/// A round status mark: a check when done, "!" when it needs the person or failed, a spinner while busy.
fn mark(ui: &mut egui::Ui, p: &Pal, state: St, number: usize) {
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(26.0), egui::Sense::hover());
    let painter = ui.painter();
    let c = rect.center();
    match state {
        St::Busy => {
            egui::Spinner::new().size(18.0).color(p.busy).paint_at(ui, rect.shrink(4.0));
        }
        St::Done => {
            painter.circle_filled(c, 12.0, p.good);
            let s = Stroke::new(2.2_f32, Color32::WHITE);
            painter.line_segment([c + Vec2::new(-5.0, 0.0), c + Vec2::new(-1.5, 3.5)], s);
            painter.line_segment([c + Vec2::new(-1.5, 3.5), c + Vec2::new(5.5, -4.0)], s);
        }
        St::Action | St::Failed => {
            painter.circle_filled(c, 12.0, color(p, state));
            painter.text(c, egui::Align2::CENTER_CENTER, "!", egui::FontId::proportional(15.0), Color32::WHITE);
        }
        St::Waiting => {
            painter.circle_filled(c, 12.0, p.field);
            painter.circle_stroke(c, 12.0, Stroke::new(1.0_f32, p.line));
            painter.text(c, egui::Align2::CENTER_CENTER, number.to_string(), egui::FontId::proportional(12.0), p.muted);
        }
    }
}

/// One line for the banner: what the gateway is doing, or what it needs.
fn banner(p: &Pal, h: &Hub) -> (String, String, Color32) {
    if let Some(error) = &h.stopped {
        return ("Stopped".into(), error.clone(), p.bad);
    }
    if let Some(s) = h.steps.iter().find(|s| s.state == St::Action) {
        return (format!("Needs you: {}", s.title), "Follow the highlighted step below.".into(), p.warn);
    }
    if let Some(s) = h.steps.iter().find(|s| s.state == St::Failed) {
        return (format!("Problem: {}", s.title), s.detail.clone(), p.bad);
    }
    if h.steps[SYNC].state != St::Done {
        return ("Setting up...".into(), "This takes a few seconds.".into(), p.busy);
    }
    let with_rtsp: Vec<_> = h.cams.iter().filter(|c| c.video != "no RTSP address").collect();
    let live = with_rtsp.iter().filter(|c| c.video == "live").count();
    let scanning = with_rtsp.iter().filter(|c| c.scanner.starts_with("scanning")).count();
    if with_rtsp.is_empty() {
        return ("Running".into(), "No camera has an RTSP address yet: add one in the dashboard (Footage > camera settings).".into(), p.good);
    }
    let color = if live == with_rtsp.len() { p.good } else { p.warn };
    (format!("Streaming {live} of {} cameras", with_rtsp.len()), format!("{scanning} scanned for accidents live. Keep this window open."), color)
}

impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _: &mut eframe::Frame) {
        ctx.request_repaint_after(Duration::from_millis(500)); // the worker thread changes what is shown
        let p = pal(ctx);
        let hub = Arc::clone(&self.hub);
        let mut h = hub.lock().unwrap();
        let mut retry = false;

        egui::CentralPanel::default().frame(egui::Frame::new().fill(p.page).inner_margin(Margin::same(20))).show(ctx, |ui| {
            egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                theme::header(ui, self.logo.as_ref(), "AcciSense Camera Gateway", |ui| {
                    if primary(ui, "Open dashboard").clicked() {
                        open_url(DASHBOARD);
                    }
                    theme::switch(ui, &self.theme_file);
                });
                ui.add_space(10.0);

                let (title, detail, c) = banner(p, &h);
                let stopped = h.stopped.is_some();
                theme::banner(ui, &title, &detail, c, |ui| {
                    if stopped && primary(ui, "Retry").clicked() {
                        retry = true;
                    }
                });
                if retry {
                    h.stopped = None;
                }
                ui.add_space(10.0);

                // setup steps: all green folds to one line, so the cameras stay in view; anything to do opens it
                let all_done = h.steps.iter().all(|s| s.state == St::Done);
                card(ui, |ui| {
                    let title = if all_done { "Setup  ·  all steps done" } else { "Setup" };
                    egui::CollapsingHeader::new(RichText::new(title).strong().size(15.0)).id_salt(("setup", all_done)).default_open(!all_done).show(ui, |ui| {
                        for i in 0..h.steps.len() {
                            let (title, state, detail, link) = {
                                let s = &h.steps[i];
                                (s.title, s.state, s.detail.clone(), s.link.clone())
                            };
                            let highlight = matches!(state, St::Action | St::Failed);
                            let frame = if highlight {
                                egui::Frame::new().fill(color(p, state).gamma_multiply(0.12)).corner_radius(CornerRadius::same(12)).inner_margin(Margin::same(10))
                            } else {
                                egui::Frame::new().inner_margin(Margin::symmetric(10, 4))
                            };
                            frame.show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                ui.horizontal_top(|ui| {
                                    mark(ui, p, state, i + 1);
                                    ui.vertical(|ui| {
                                        ui.label(RichText::new(title).strong());
                                        if !detail.is_empty() {
                                            let text = RichText::new(&detail).size(12.5);
                                            ui.label(if highlight { text.color(p.ink) } else { text.color(p.muted) });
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
                                                if primary_enabled(ui, ready, "Connect").clicked() {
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
                        ui.label(RichText::new("They appear after the first sync.").color(p.muted));
                    }
                    let cams = h.cams.clone();
                    for cam in &cams {
                        egui::Frame::new().fill(p.field).corner_radius(CornerRadius::same(12)).inner_margin(Margin::same(12)).show(ui, |ui| {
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
                                    ui.label(RichText::new(detail).color(p.muted).size(12.5));
                                });
                                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                    if cam.video != "no RTSP address" {
                                        let mut on = !h.scan_off.contains(&cam.id);
                                        if ui.checkbox(&mut on, "Scan").changed() {
                                            if on { h.scan_off.remove(&cam.id); } else { h.scan_off.insert(cam.id.clone()); }
                                        }
                                        if cam.scanner.starts_with("scanning") {
                                            pill(ui, "AI scanning", p.good);
                                        }
                                    }
                                    let c = match cam.video.as_str() { "live" => p.good, "offline" => p.bad, _ => p.muted };
                                    pill(ui, if cam.video == "no RTSP address" { "not set up" } else { &cam.video }, c);
                                });
                            });
                        });
                    }
                });
                ui.add_space(10.0);

                // a camera at another place
                card(ui, |ui| {
                    egui::CollapsingHeader::new(RichText::new("Camera at another place (a teammate's Mac or PC)").strong().size(15.0)).show(ui, |ui| {
                        for (n, text) in [
                            "Invite your teammate's email to this tailnet in the Tailscale admin page (Users > Invite).",
                            "Send them the relay app: AcciSense-Relay.dmg for a Mac, AcciSense-Relay-Windows.zip for a PC. It walks them through Tailscale and asks for the camera's RTSP address.",
                            "When the camera connects, they send you an address like rtsp://100.x.x.x:8554/camera-xxxx.",
                            "Paste it as the camera's RTSP address in the dashboard (Footage > camera settings). This window then streams and scans it.",
                        ].iter().enumerate() {
                            ui.horizontal_top(|ui| {
                                ui.label(RichText::new(format!("{}.", n + 1)).strong().color(p.muted));
                                ui.label(RichText::new(*text).size(13.0));
                            });
                        }
                        ui.horizontal_wrapped(|ui| {
                            if primary(ui, "Copy Mac app link").clicked() {
                                ui.ctx().copy_text(RELAY_DMG.to_string());
                            }
                            if primary(ui, "Copy Windows app link").clicked() {
                                ui.ctx().copy_text(RELAY_WIN.to_string());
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
                        egui::Frame::new().fill(p.field).corner_radius(CornerRadius::same(10)).inner_margin(Margin::same(10)).show(ui, |ui| {
                            egui::ScrollArea::vertical().id_salt("log").max_height(240.0).stick_to_bottom(true).show(ui, |ui| {
                                ui.add(egui::Label::new(RichText::new(text).monospace().size(11.5).color(p.ink)).wrap());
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
