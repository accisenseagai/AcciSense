//! The window: setup steps (with what to do when one needs a person), cameras and their scanners, and the log.

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use eframe::egui::{self, Color32, RichText};

use crate::core::{open_url, run, St, Shared, ADDRESS, SUPABASE, TS_INSTALL};

const DASHBOARD: &str = "https://accisense.vercel.app";
const RELAY_ZIP: &str = "https://accisense.vercel.app/downloads/AcciSense-Camera-Relay-Mac.zip";

pub struct App {
    hub: Shared,
    url: String,
    key: String,
    show_log: bool,
}

impl App {
    pub fn new(hub: Shared) -> Self {
        App { hub, url: String::new(), key: String::new(), show_log: false }
    }
}

fn start(hub: &Shared) {
    let hub = Arc::clone(hub);
    thread::spawn(move || run(hub, false, false));
}

pub fn launch(hub: Shared) -> eframe::Result {
    start(&hub);
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default().with_title("AcciSense Camera Gateway").with_inner_size([760.0, 720.0]).with_min_inner_size([560.0, 480.0]),
        ..Default::default()
    };
    eframe::run_native("AcciSense Camera Gateway", options, Box::new(|_| Ok(Box::new(App::new(hub)))))
}

fn color(state: St) -> Color32 {
    match state {
        St::Done => Color32::from_rgb(34, 160, 90),
        St::Busy => Color32::from_rgb(60, 130, 220),
        St::Failed => Color32::from_rgb(210, 60, 50),
        St::Action => Color32::from_rgb(225, 150, 20),
        St::Waiting => Color32::from_gray(150),
    }
}

fn dot(ui: &mut egui::Ui, c: Color32) {
    let (rect, _) = ui.allocate_exact_size(egui::vec2(12.0, 16.0), egui::Sense::hover());
    ui.painter().circle_filled(rect.center(), 5.0, c);
}

impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _: &mut eframe::Frame) {
        ctx.request_repaint_after(Duration::from_millis(500)); // the worker thread changes what is shown
        let hub = Arc::clone(&self.hub);
        let mut h = hub.lock().unwrap();
        let mut retry = false;

        egui::TopBottomPanel::top("top").show(ctx, |ui| {
            ui.add_space(6.0);
            ui.horizontal(|ui| {
                ui.heading("AcciSense Camera Gateway");
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    if ui.button("Open dashboard").clicked() {
                        open_url(DASHBOARD);
                    }
                });
            });
            ui.label(RichText::new("Keeps the cameras streaming to the dashboard and scans them for accidents. Leave this window open.").weak());
            ui.add_space(6.0);
        });

        egui::CentralPanel::default().show(ctx, |ui| {
            egui::ScrollArea::vertical().show(ui, |ui| {
                if let Some(error) = h.stopped.clone() {
                    ui.horizontal(|ui| {
                        ui.colored_label(color(St::Failed), format!("Stopped: {error}"));
                        if ui.button("Retry").clicked() {
                            h.stopped = None;
                            retry = true;
                        }
                    });
                    ui.add_space(6.0);
                }

                ui.strong("Setup");
                ui.add_space(2.0);
                for i in 0..h.steps.len() {
                    let (title, state, detail, link) = {
                        let s = &h.steps[i];
                        (s.title, s.state, s.detail.clone(), s.link.clone())
                    };
                    ui.horizontal_top(|ui| {
                        dot(ui, color(state));
                        ui.vertical(|ui| {
                            ui.label(RichText::new(title).strong());
                            if !detail.is_empty() {
                                let text = RichText::new(&detail);
                                ui.label(if state == St::Action { text.color(color(St::Action)) } else if state == St::Failed { text.color(color(St::Failed)) } else { text.weak() });
                            }
                            ui.horizontal(|ui| {
                                if let Some((button, url)) = &link {
                                    if ui.button(button).clicked() {
                                        open_url(url);
                                    }
                                }
                                if i == TS_INSTALL && state == St::Action && ui.button("Install Tailscale").clicked() {
                                    h.install_tailscale = true;
                                }
                                if i == ADDRESS && !h.public_url.is_empty() && ui.small_button("Copy address").clicked() {
                                    ui.ctx().copy_text(h.public_url.clone());
                                }
                            });
                            if i == SUPABASE {
                                if let Some(message) = h.need_key.clone() {
                                    ui.label(message);
                                    egui::Grid::new("key").num_columns(2).show(ui, |ui| {
                                        ui.label("Supabase URL");
                                        ui.add(egui::TextEdit::singleline(&mut self.url).hint_text("https://<project>.supabase.co").desired_width(380.0));
                                        ui.end_row();
                                        ui.label("Service key");
                                        ui.add(egui::TextEdit::singleline(&mut self.key).password(true).desired_width(380.0));
                                        ui.end_row();
                                    });
                                    let ready = self.url.trim().starts_with("https://") && !self.key.trim().is_empty();
                                    if ui.add_enabled(ready, egui::Button::new("Connect")).clicked() {
                                        h.key_reply = Some((self.url.trim().to_string(), std::mem::take(&mut self.key)));
                                    }
                                }
                            }
                        });
                    });
                    ui.add_space(4.0);
                }

                ui.separator();
                ui.strong("Cameras");
                if h.cams.is_empty() {
                    ui.label(RichText::new("No cameras yet (they appear after the first sync).").weak());
                } else {
                    let cams = h.cams.clone();
                    egui::Grid::new("cams").striped(true).num_columns(5).spacing([14.0, 6.0]).show(ui, |ui| {
                        for head in ["Camera", "Video", "Accident scanner", "Last alert sent", "Scan"] {
                            ui.label(RichText::new(head).weak());
                        }
                        ui.end_row();
                        for cam in &cams {
                            ui.label(format!("{}  {}", cam.id, cam.name));
                            let c = match cam.video.as_str() { "live" => color(St::Done), "offline" => color(St::Failed), _ => color(St::Waiting) };
                            ui.colored_label(c, &cam.video);
                            ui.label(&cam.scanner);
                            ui.label(if cam.last_alert.is_empty() { "-" } else { &cam.last_alert });
                            if cam.video == "no RTSP address" {
                                ui.label("");
                            } else {
                                let mut on = !h.scan_off.contains(&cam.id);
                                if ui.checkbox(&mut on, "").changed() {
                                    if on { h.scan_off.remove(&cam.id); } else { h.scan_off.insert(cam.id.clone()); }
                                }
                            }
                            ui.end_row();
                        }
                    });
                }
                ui.add_space(4.0);
                ui.label(RichText::new("Give a camera its RTSP address in the dashboard: Footage > the camera's settings. It shows up here within 10 s.").weak());

                ui.add_space(6.0);
                egui::CollapsingHeader::new("Camera at another place (a teammate's Mac)?").show(ui, |ui| {
                    ui.label("1. In the Tailscale admin page, invite your teammate's email to this tailnet (Users > Invite).");
                    ui.label("2. Send her the Mac relay: she unzips it and double-clicks \"Start AcciSense Relay.command\". It walks her through Tailscale and asks for the camera's RTSP address.");
                    ui.label("3. When her camera connects, she sends you an address like rtsp://100.x.x.x:8554/camera-xxxx.");
                    ui.label("4. Paste that address as the camera's RTSP address in the dashboard (Footage > camera settings). This window pulls it, shows it on the dashboard and scans it for accidents.");
                    ui.horizontal(|ui| {
                        if ui.button("Invite in Tailscale").clicked() {
                            open_url("https://login.tailscale.com/admin/users");
                        }
                        if ui.button("Copy Mac relay download link").clicked() {
                            ui.ctx().copy_text(RELAY_ZIP.to_string());
                        }
                        if ui.button("Open Footage").clicked() {
                            open_url(&format!("{DASHBOARD}/#footage"));
                        }
                    });
                });

                ui.add_space(6.0);
                ui.horizontal(|ui| {
                    ui.toggle_value(&mut self.show_log, "Show log");
                    if ui.button("Open folder").clicked() {
                        open_url(&h.base.to_string_lossy());
                    }
                });
                if self.show_log {
                    let text: String = h.log.iter().rev().take(200).cloned().collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
                    egui::ScrollArea::vertical().id_salt("log").max_height(220.0).stick_to_bottom(true).show(ui, |ui| {
                        ui.add(egui::Label::new(RichText::new(text).monospace().size(11.0)).wrap());
                    });
                }
            });
        });
        drop(h);
        if retry {
            start(&self.hub);
        }
    }
}
