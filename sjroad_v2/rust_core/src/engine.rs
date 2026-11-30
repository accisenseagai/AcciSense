//! The accident engine of detect_accidents.py (AccidentEngine, severity, triage), ported line by line to Rust.
//! Same thresholds, same order of evaluation (insertion-ordered maps, as Python dicts), and NumPy's way of summing
//! (pairwise) and taking medians, so its alerts can be checked against the Python engine on the cached test clips
//! (rust_core/parity.py). The comments of the Python file explain WHY each rule exists; they are not repeated here.

use indexmap::IndexMap;
use std::collections::{HashSet, VecDeque};

// ---- settings (copied from detect_accidents.py) ----
pub const MIN_SPEED: f64 = 0.8;
pub const DECEL_HI: f64 = 0.65;
pub const TURN_LO: f64 = 30.0;
pub const TURN_HI: f64 = 70.0;
pub const DECEL_RATE_LO: f64 = 3.0;
pub const DECEL_RATE_HI: f64 = 8.0;
pub const JERK_LO: f64 = 1.0;
pub const JERK_HI: f64 = 2.5;
pub const OVERLAP_MIN: f64 = 0.10;
pub const OVERLAP_FULL: f64 = 0.20;
pub const AFTER_CONTACT_S: f64 = 0.6;
pub const PAIR_THRESH: f64 = 0.55;
pub const WINDOW_S: f64 = 1.2;
pub const MIN_HITS: usize = 3;
pub const COOLDOWN_S: f64 = 20.0;
pub const HIST_SECONDS: f64 = 2.0;
pub const RELINK_S: f64 = 0.8;
pub const RELINK_DIST: f64 = 1.0;
pub const DYN_HOLD_S: f64 = 0.4;
pub const RECENT_S: f64 = 0.25;
pub const RIDER_CLS: i64 = 0;
pub const SWALLOW_S: f64 = 1.0;
pub const SWALLOW_CLOSING: f64 = 1.5;
pub const SWALLOW_GROW: f64 = 1.25;
pub const SWALLOW_STEADY: f64 = 0.10;
pub const SWALLOW_MAX: f64 = 2.0;
pub const STRAND_SPEED: f64 = 0.3;
pub const STRAND_DIFF: f64 = 0.5;
pub const STRAND_STILL: f64 = 0.15;
pub const STRAND_TEXTURE: f64 = 1.4;
pub const STRAND_AREA: f64 = 0.0026;
pub const STRAND_GRAY: f64 = 18.0;
pub const VIEW_EVERY_S: f64 = 0.2;
pub const VIEW_KEEP_S: f64 = 8.0;
pub const STRAND_HIT_S: f64 = 0.5;
pub const STRAND_HIT_DIFF: f64 = 0.7;
pub const MIN_TRACK_AGE_S: f64 = 0.5;
pub const MIN_TRACK_CONF: f64 = 0.30;
pub const DYN_SPAN_S: f64 = 0.4;
pub const EDGE_FRAC: f64 = 0.005;
pub const MIN_DET_PX: f64 = 18.0;
pub const NEW_CONTACT_S: f64 = 1.0;
pub const EMERGE_S: f64 = 0.3;
pub const OLD_CONTACT_PENALTY: f64 = 0.6;
pub const VERIFY_S: f64 = 1.0;
pub const POST_SLOW_FRAC: f64 = 0.5;
pub const RECOVER_FRAC: f64 = 0.8;
pub const BOUNCE_DEG: f64 = 100.0;
pub const ORIENT_CHANGE: f64 = 0.35;
pub const JUMP_LEN: f64 = 1.0;
pub const REJECT_MUTE_S: f64 = 2.0;
pub const ALERT_CONF_MIN: f64 = 0.50;
pub const DEGRADED_BONUS: f64 = 0.10;
pub const SOLO_SPEED: f64 = 1.2;
pub const SOLO_DROP: f64 = 0.6;
pub const SOLO_STOP_S: f64 = 0.6;
pub const SOLO_REST: f64 = 0.5;
pub const SOLO_SHAPE: f64 = 0.30;
pub const SOLO_STEADY: f64 = 0.15;
pub const DAMAGE_WINDOW_S: f64 = 2.0;
pub const DAMAGE_MIN_VOTES: usize = 5;
pub const DAMAGE_CONF_MIN: f64 = 0.60;
pub const DAMAGE_ENTER: f64 = 0.60;
pub const DAMAGE_EXIT: f64 = 0.30;
pub const IMPACT_BINS: [f64; 3] = [1.5, 2.5, 4.0];
pub const DMG_EVERY_S: f64 = 1.0 / 6.0;
pub const DMG_PEAK_CONF: f64 = 0.70;
pub const DMG_KEEP_CONF: f64 = 0.50;
pub const DMG_KEEP_SIZE: f64 = 0.12;
pub const DMG_SITE_IOU: f64 = 0.3;
pub const DMG_WINDOW_S: f64 = 1.5;
pub const DMG_SHARE: f64 = 0.6;
pub const DMG_MIN_SCANS: usize = 4;
pub const DMG_GRACE_S: f64 = 1.0;
pub const DMG_MOVER_S: f64 = 2.0;
pub const DMG_STILL: f64 = 0.5;
pub const DMG_WAIT: bool = true;
pub const DMG_GAP_S: f64 = 0.7;
pub const DMG_FORGET_S: f64 = 5.0;
pub const DMG_BRAKE: f64 = 0.4;
pub const DMG_BRAKE_S: f64 = 4.0;
pub const DEBRIS_PAD: f64 = 0.15;
pub const DEBRIS_DIFF: f64 = 25.0;

pub fn severity_name(level: i64) -> &'static str {
    match level {
        1 => "MINOR",
        2 => "MODERATE",
        3 => "SEVERE",
        4 => "CRITICAL",
        _ => "NONE",
    }
}

// ---- NumPy-compatible arithmetic ----

/// np.sum's pairwise summation for float64 (same grouping, so the same rounding).
pub fn np_sum(a: &[f64]) -> f64 {
    let n = a.len();
    if n < 8 {
        let mut res = 0.0;
        for x in a {
            res += x;
        }
        res
    } else if n <= 128 {
        let mut r = [a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7]];
        let mut i = 8;
        while i < n - (n % 8) {
            for j in 0..8 {
                r[j] += a[i + j];
            }
            i += 8;
        }
        let mut res = ((r[0] + r[1]) + (r[2] + r[3])) + ((r[4] + r[5]) + (r[6] + r[7]));
        while i < n {
            res += a[i];
            i += 1;
        }
        res
    } else {
        let mut n2 = n / 2;
        n2 -= n2 % 8;
        np_sum(&a[..n2]) + np_sum(&a[n2..])
    }
}

pub fn np_mean(a: &[f64]) -> f64 {
    np_sum(a) / a.len() as f64
}

pub fn np_median(a: &[f64]) -> f64 {
    let mut v = a.to_vec();
    v.sort_by(|x, y| x.partial_cmp(y).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    if n == 0 {
        return f64::NAN;
    }
    if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    }
}

pub fn np_std(a: &[f64]) -> f64 {
    if a.is_empty() {
        return f64::NAN;
    }
    let m = np_mean(a);
    let sq: Vec<f64> = a.iter().map(|x| (x - m) * (x - m)).collect();
    (np_sum(&sq) / a.len() as f64).sqrt()
}

fn norm(v: [f64; 2]) -> f64 {
    (v[0] * v[0] + v[1] * v[1]).sqrt()
}

pub fn ramp(x: f64, lo: f64, hi: f64) -> f64 {
    ((x - lo) / (hi - lo)).clamp(0.0, 1.0)
}

pub type BoxF = [f64; 4];

/// (intersection / smaller area, IoU) of two boxes.
pub fn overlap(a: &BoxF, b: &BoxF) -> (f64, f64) {
    let iw = a[2].min(b[2]) - a[0].max(b[0]);
    let ih = a[3].min(b[3]) - a[1].max(b[1]);
    if iw <= 0.0 || ih <= 0.0 {
        return (0.0, 0.0);
    }
    let inter = iw * ih;
    let aa = (a[2] - a[0]) * (a[3] - a[1]);
    let ab = (b[2] - b[0]) * (b[3] - b[1]);
    (inter / aa.min(ab).max(1e-6), inter / (aa + ab - inter).max(1e-6))
}

fn union(a: &BoxF, b: &BoxF) -> BoxF {
    [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])]
}

// ---- one tracked vehicle ----

#[derive(Clone, Copy, Debug)]
pub struct Pt {
    pub t: f64,
    pub cx: f64,
    pub cy: f64,
    pub size: f64,
    pub aspect: f64,
}

#[derive(Clone, Debug)]
pub struct Dyn {
    pub score: f64,
    pub before: Option<[f64; 2]>,
    pub kind: &'static str,
}

#[derive(Clone, Debug)]
pub struct Track {
    pub id: i64,
    pub pts: VecDeque<Pt>,
    pub bx: BoxF,
    pub last_seen: f64,
    pub cls: i64,
    pub dyn_hist: VecDeque<(f64, Dyn)>,
    pub first_seen: Option<f64>,
    pub conf: Option<f64>,
    pub contact_t: f64,
    pub votes: VecDeque<(f64, i64, f64)>,
    pub dmg: i64,
    pub motion: VecDeque<(f64, f64, f64)>,
    pub braked: (f64, f64),
    pub edge_t: f64,
    pub vru: bool,
}

impl Track {
    fn new(id: i64) -> Self {
        Track {
            id, pts: VecDeque::new(), bx: [0.0; 4], last_seen: 0.0, cls: 2, dyn_hist: VecDeque::new(), first_seen: None,
            conf: None, contact_t: -9.0, votes: VecDeque::new(), dmg: 0, motion: VecDeque::new(), braked: (-9.0, 0.0),
            edge_t: -9.0, vru: false,
        }
    }

    fn add(&mut self, t: f64, b: BoxF, cls: i64, level: i64, conf: f64) {
        self.cls = cls;
        if self.first_seen.is_none() {
            self.first_seen = Some(t);
        }
        self.conf = Some(match self.conf {
            None => conf,
            Some(c) => 0.8 * c + 0.2 * conf,
        });
        self.votes.push_back((t, level, conf));
        while self.votes.front().is_some_and(|v| t - v.0 > DAMAGE_WINDOW_S) {
            self.votes.pop_front();
        }
        let (w, h) = ((b[2] - b[0]).max(1.0), (b[3] - b[1]).max(1.0));
        self.pts.push_back(Pt { t, cx: (b[0] + b[2]) / 2.0, cy: (b[1] + b[3]) / 2.0, size: w.max(h), aspect: w / h });
        self.bx = b;
        self.last_seen = t;
        while self.pts.front().is_some_and(|p| t - p.t > HIST_SECONDS) {
            self.pts.pop_front();
        }
    }

    pub fn damage_level(&mut self, now: f64) -> i64 {
        let votes: Vec<(i64, f64)> = self.votes.iter().filter(|v| now - v.0 <= DAMAGE_WINDOW_S).map(|v| (v.1, v.2)).collect();
        if votes.len() < DAMAGE_MIN_VOTES {
            return self.dmg;
        }
        let total: f64 = votes.iter().fold(0.0, |s, v| s + v.1);
        let share = if total > 0.0 { votes.iter().filter(|v| v.0 > 0).fold(0.0, |s, v| s + v.1) / total } else { 0.0 };
        if share >= DAMAGE_ENTER {
            let mut weight: IndexMap<i64, f64> = IndexMap::new();
            for (l, w) in &votes {
                if *l > 0 {
                    *weight.entry(*l).or_insert(0.0) += w;
                }
            }
            self.dmg = best_vote(&weight);
        } else if share <= DAMAGE_EXIT {
            self.dmg = 0;
        }
        self.dmg
    }

    pub fn velocity(&self, t_lo: f64, t_hi: f64, span: f64) -> Option<[f64; 2]> {
        let seg: Vec<&Pt> = self.pts.iter().filter(|p| t_lo <= p.t && p.t <= t_hi).collect();
        if seg.len() < 2 || seg[seg.len() - 1].t - seg[0].t < span {
            return None;
        }
        let (first, last) = (seg[0], seg[seg.len() - 1]);
        let dt = last.t - first.t;
        let sizes: Vec<f64> = seg.iter().map(|p| p.size).collect();
        let size = np_mean(&sizes).max(1.0);
        Some([(last.cx - first.cx) / dt / size, (last.cy - first.cy) / dt / size])
    }

    fn dynamics_held(&mut self, now: f64) -> Dyn {
        let d = self.dynamics(now);
        self.dyn_hist.push_back((now, d));
        while self.dyn_hist.front().is_some_and(|h| now - h.0 > DYN_HOLD_S) {
            self.dyn_hist.pop_front();
        }
        let mut best = &self.dyn_hist[0].1;
        for h in self.dyn_hist.iter().skip(1) {
            if h.1.score > best.score {
                best = &h.1;
            }
        }
        best.clone()
    }

    fn dynamics(&self, now: f64) -> Dyn {
        let (before, recent) = (self.velocity(now - 1.4, now - RECENT_S, DYN_SPAN_S), self.velocity(now - RECENT_S, now, 0.08));
        let (Some(before), Some(recent)) = (before, recent) else {
            return Dyn { score: 0.0, before: None, kind: "" };
        };
        let (sb, sr) = (norm(before), norm(recent));
        let (mut decel, mut turn) = (0.0, 0.0);
        if sb >= MIN_SPEED {
            let frac = ramp((sb - sr) / sb, 0.3, DECEL_HI);
            decel = match self.velocity(now - 2.0 * RECENT_S, now - RECENT_S, 0.08) {
                Some(mid) => frac.min(ramp((norm(mid) - sr) / RECENT_S, DECEL_RATE_LO, DECEL_RATE_HI)),
                None => frac,
            };
            if sr > 0.3 {
                let cosang = ((before[0] * recent[0] + before[1] * recent[1]) / (sb * sr)).clamp(-1.0, 1.0);
                turn = ramp(cosang.acos().to_degrees(), TURN_LO, TURN_HI);
            }
        }
        let jerk = ramp(sr - sb, JERK_LO, JERK_HI);
        // Python: max((decel, "sudden stop"), (turn, "sudden turn"), (jerk, "sudden speed-up")): ties go to the
        // greater string
        let mut best = (decel, "sudden stop");
        for c in [(turn, "sudden turn"), (jerk, "sudden speed-up")] {
            if c.0 > best.0 || (c.0 == best.0 && c.1 > best.1) {
                best = c;
            }
        }
        Dyn { score: best.0, before: Some(before), kind: if best.0 > 0.0 { best.1 } else { "" } }
    }
}

/// max(votes, key=lambda L: (votes[L], L))
fn best_vote(votes: &IndexMap<i64, f64>) -> i64 {
    let mut best: Option<(f64, i64)> = None;
    for (l, w) in votes {
        if best.map_or(true, |b| (*w, *l) > b) {
            best = Some((*w, *l));
        }
    }
    best.map_or(0, |b| b.1)
}

// ---- engine state ----

#[derive(Clone, Debug)]
pub struct Contact {
    pub first: f64,
    pub last: f64,
    pub deep: f64,
    pub emerged: bool,
    pub judged: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MuteKey {
    Id(i64),
    Solo(i64),
}

#[derive(Clone, Debug)]
pub struct Pre {
    pub sb: f64,
    pub v: [f64; 2],
    pub aspect: f64,
}

#[derive(Clone, Debug)]
pub struct Cand {
    pub key: Vec<i64>,
    pub t0: f64,
    pub bx: BoxF,
    pub impact: f64,
    pub reasons: Vec<String>,
    pub pre: Vec<(i64, Pre)>,
    pub score: f64,
}

#[derive(Clone, Debug)]
pub struct Site {
    pub bx: BoxF,
    pub first: f64,
    pub last: f64,
    pub hits: VecDeque<(f64, f64, f64, f64, f64, i64)>,
    pub done: bool,
    pub level: i64,
    pub peak: f64,
}

#[derive(Clone, Debug)]
pub struct View {
    pub t: f64,
    pub gray: Vec<i16>,
    pub gw: usize,
    pub gh: usize,
    pub w: f64,
    pub h: f64,
    pub boxes: Vec<(i64, BoxF)>,
}

#[derive(Clone, Debug)]
pub struct Info {
    pub t_event: f64,
    pub reasons: Vec<String>,
    pub evidence: f64,
    pub degraded: bool,
    pub kind: &'static str,
    pub vru: bool,
}

#[derive(Clone, Debug)]
pub struct Alert {
    pub conf: f64,
    pub ids: Vec<i64>,
    pub bx: BoxF,
    pub impact: f64,
    pub info: Info,
}

/// One detection: x1, y1, x2, y2, track id, confidence, class (the tracker's Nx7 row).
pub type Det = [f32; 7];

#[derive(Default, Clone, Debug)]
pub struct Stats {
    pub candidates: u64,
    pub verified: u64,
    pub rejected: u64,
    pub relinks: u64,
    pub damage: u64,
    pub solo: u64,
    pub ids: u64,
}

pub struct Engine {
    pub level_of: IndexMap<i64, i64>,
    pub tracks: IndexMap<i64, Track>,
    pub hits: IndexMap<(i64, i64), VecDeque<(f64, f64, f64)>>,
    pub muted: IndexMap<MuteKey, f64>,
    pub alias: IndexMap<i64, i64>,
    pub events: Vec<String>,
    pub contact: IndexMap<(i64, i64), Contact>,
    pub pending: Vec<Cand>,
    pub degraded: bool,
    pub stats: Stats,
    pub recent: Vec<(f64, BoxF, Vec<i64>)>,
    pub sites: Vec<Site>,
    pub scans: VecDeque<f64>,
    pub scan_start: Option<f64>,
    pub movers: VecDeque<(f64, f64, f64, f64, f64, i64)>,
    pub rider_cls: Option<i64>,
    pub two_wheel: HashSet<i64>,
    pub wheeled: HashSet<i64>,
    pub dets: Vec<Det>,
    pub views: VecDeque<View>,
    pub det_side: f64,
    next_scan: Option<f64>,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new(IndexMap::new())
    }
}

impl Engine {
    pub fn new(level_of: IndexMap<i64, i64>) -> Self {
        Engine {
            level_of, tracks: IndexMap::new(), hits: IndexMap::new(), muted: IndexMap::new(), alias: IndexMap::new(),
            events: Vec::new(), contact: IndexMap::new(), pending: Vec::new(), degraded: false, stats: Stats::default(),
            recent: Vec::new(), sites: Vec::new(), scans: VecDeque::new(), scan_start: None, movers: VecDeque::new(),
            rider_cls: Some(RIDER_CLS), two_wheel: [1, 3].into_iter().collect(), wheeled: HashSet::new(), dets: Vec::new(),
            views: VecDeque::new(), det_side: 640.0, next_scan: None,
        }
    }

    pub fn scene_cut(&mut self) {
        self.tracks.clear();
        self.hits.clear();
        self.muted.clear();
        self.alias.clear();
        self.contact.clear();
        self.movers.clear();
        self.scans.clear();
        self.wheeled.clear();
        self.views.clear();
        self.pending.clear();
        self.sites.clear();
        self.scan_start = None;
        self.recent.clear();
    }

    pub fn canon(&self, tid: i64) -> i64 {
        *self.alias.get(&tid).unwrap_or(&tid)
    }

    fn muted_until(&self, k: MuteKey) -> f64 {
        *self.muted.get(&k).unwrap_or(&0.0)
    }

    fn reliable(tr: &Track, t: f64) -> bool {
        tr.first_seen.is_some_and(|f| t - f >= MIN_TRACK_AGE_S) && tr.conf.unwrap_or(0.0) >= MIN_TRACK_CONF
    }

    fn relink(&mut self, b: &BoxF, t: f64, present: &HashSet<i64>, tid: i64) -> i64 {
        let (cx, cy) = ((b[0] + b[2]) / 2.0, (b[1] + b[3]) / 2.0);
        let size = (b[2] - b[0]).max(b[3] - b[1]);
        let (mut best, mut best_d) = (None, 1e18);
        for s in self.tracks.values() {
            if present.contains(&s.id) || !(0.0 < t - s.last_seen && t - s.last_seen <= RELINK_S) || s.last_seen - s.contact_t > 0.2 {
                continue;
            }
            if s.last_seen - s.first_seen.unwrap_or(s.last_seen) < MIN_TRACK_AGE_S {
                continue;
            }
            let p = s.pts[s.pts.len() - 1];
            let d = (cx - p.cx).hypot(cy - p.cy);
            if d <= RELINK_DIST * size.max(p.size) && 0.4 <= size / p.size.max(1.0) && size / p.size.max(1.0) <= 2.5 && d < best_d {
                best = Some(s.id);
                best_d = d;
            }
        }
        let Some(best) = best else { return tid };
        self.alias.insert(tid, best);
        self.stats.relinks += 1;
        self.events.push(format!("[relink] {t:6.2}s  tracker id {tid} treated as the same vehicle as #{best}"));
        best
    }

    pub fn view_due(&self, t: f64) -> bool {
        self.views.back().map_or(true, |v| t - v.t >= 0.9 * VIEW_EVERY_S)
    }

    /// dets: rows (x1, y1, x2, y2, track id, conf, class); low_light/blurry/shake: SceneMonitor flags; view: small grey
    /// picture (uint8, row-major gh x gw) + the frame's width and height, or None.
    pub fn update(&mut self, t: f64, dets: &[Det], low_light: bool, blurry: bool, shake: bool, view: Option<(Vec<u8>, usize, usize, f64, f64)>) -> Vec<Alert> {
        self.degraded = low_light || blurry;
        let everything: Vec<Det> = dets.to_vec();
        for d in &everything {
            if self.rider_cls.map_or(true, |r| d[6] != r as f32) {
                self.wheeled.insert(d[4] as i64);
            }
        }
        self.dets = everything.iter().filter(|d| self.wheeled.contains(&(d[4] as i64))).cloned().collect();
        let rows: Vec<(BoxF, i64, i64, f64)> = self
            .dets
            .iter()
            .map(|d| ([d[0] as f64, d[1] as f64, d[2] as f64, d[3] as f64], d[4] as i64, d[6] as i64, d[5] as f64))
            .collect();
        let mut present: HashSet<i64> =
            rows.iter().filter(|r| self.alias.contains_key(&r.1) || self.tracks.contains_key(&r.1)).map(|r| self.canon(r.1)).collect();
        let raw: HashSet<i64> = rows.iter().map(|r| r.1).collect();
        let mut used: HashSet<i64> = HashSet::new();
        for (b, tid, cls, conf) in &rows {
            let (b, tid, cls, conf) = (*b, *tid, *cls, *conf);
            if let Some(&a) = self.alias.get(&tid) {
                if raw.contains(&a) || used.contains(&a) {
                    self.alias.shift_remove(&tid);
                }
            }
            used.insert(self.canon(tid));
            let cid = if self.alias.contains_key(&tid) || self.tracks.contains_key(&tid) {
                self.canon(tid)
            } else {
                let c = self.relink(&b, t, &present, tid);
                present.insert(c);
                c
            };
            let mut lvl = *self.level_of.get(&cls).unwrap_or(&0);
            if lvl != 0 && conf < DAMAGE_CONF_MIN {
                lvl = 0;
            }
            if !self.tracks.contains_key(&cid) {
                self.tracks.insert(cid, Track::new(cid));
                self.stats.ids += 1;
            }
            let edge = self.views.back().map(|v| (v.w, v.h));
            let rider = self.rider_cls;
            let two = self.two_wheel.contains(&cls);
            let tr = self.tracks.get_mut(&cid).expect("track");
            tr.add(t, b, cls, lvl, conf);
            tr.vru |= rider == Some(cls) || two;
            if let Some((w, h)) = edge {
                if (b[0] / w).min(b[1] / h).min(1.0 - b[2] / w).min(1.0 - b[3] / h) < EDGE_FRAC {
                    tr.edge_t = t;
                }
            }
        }
        let boxes: Vec<(i64, BoxF)> = everything
            .iter()
            .map(|d| {
                let id = d[4] as i64;
                (if self.wheeled.contains(&id) { self.canon(id) } else { -1 }, [d[0] as f64, d[1] as f64, d[2] as f64, d[3] as f64])
            })
            .collect();
        if let Some((gray, gw, gh, w, h)) = view {
            if self.view_due(t) {
                self.views.push_back(View { t, gray: gray.into_iter().map(|g| g as i16).collect(), gw, gh, w, h, boxes: boxes.clone() });
                while self.views.front().is_some_and(|v| t - v.t > VIEW_KEEP_S) {
                    self.views.pop_front();
                }
            }
        }
        let gone_ids: Vec<i64> = self.tracks.iter().filter(|(_, v)| t - v.last_seen > 1.5).map(|(k, _)| *k).collect();
        let gone: Vec<Track> = gone_ids.iter().map(|k| self.tracks.shift_remove(k).expect("gone track")).collect();
        let tracks = &self.tracks;
        self.hits.retain(|k, _| tracks.contains_key(&k.0) && tracks.contains_key(&k.1));
        self.alias.retain(|_, v| tracks.contains_key(v));
        self.contact.retain(|_, v| t - v.last <= 1.5);
        let keep: HashSet<i64> = self.tracks.keys().chain(self.alias.keys()).cloned().collect();
        self.wheeled.retain(|i| keep.contains(i));
        self.muted.retain(|_, v| *v > t);

        let active: Vec<i64> = self.tracks.iter().filter(|(_, v)| v.last_seen == t).map(|(k, _)| *k).collect();
        for id in &active {
            self.tracks.get_mut(id).expect("active").damage_level(t);
        }
        let mut out = Vec::new();
        if shake {
            self.hits.clear();
            return out;
        }
        for tr in &gone {
            out.extend(self.stranded(tr, t, &boxes));
        }
        let mut dynm: IndexMap<i64, Dyn> = IndexMap::new();
        for id in &active {
            let d = self.tracks.get_mut(id).expect("active").dynamics_held(t);
            dynm.insert(*id, d);
        }
        while self.movers.front().is_some_and(|m| t - m.0 > DMG_MOVER_S + DMG_WINDOW_S + 1.0) {
            self.movers.pop_front();
        }
        for id in &active {
            let tr = self.tracks.get_mut(id).expect("active");
            let v = if Self::reliable(tr, t) { tr.velocity(t - 0.3, t, 0.08) } else { None };
            let Some(v) = v else { continue };
            let speed = norm(v);
            let last = tr.pts[tr.pts.len() - 1];
            tr.motion.push_back((t, speed, last.aspect));
            let peak = tr.motion.iter().filter(|q| q.0 >= t - SOLO_STOP_S).map(|q| q.1).fold(f64::NEG_INFINITY, f64::max);
            if peak >= MIN_SPEED && ((peak - speed) / peak > tr.braked.1 || t - tr.braked.0 > DMG_BRAKE_S) {
                tr.braked = (t, (peak - speed) / peak);
            }
            while tr.motion.front().is_some_and(|q| t - q.0 > 3.0) {
                tr.motion.pop_front();
            }
            if speed >= MIN_SPEED {
                self.movers.push_back((t, last.cx, last.cy, last.size, speed, tr.id));
            }
            out.extend(self.solo(*id, t));
        }
        let thr = PAIR_THRESH + if self.degraded { DEGRADED_BONUS } else { 0.0 };
        let need = MIN_HITS + if self.degraded { 1 } else { 0 };
        for i in 0..active.len() {
            for j in i + 1..active.len() {
                let (aid, bid) = (active[i], active[j]);
                let (abox, bbox) = (self.tracks[&aid].bx, self.tracks[&bid].bx);
                let (o_min, iou) = overlap(&abox, &bbox);
                let key = (aid.min(bid), aid.max(bid));
                let mut cs = self.contact.get(&key).cloned();
                if iou > 0.85 {
                    continue;
                }
                let o_eff;
                if o_min >= OVERLAP_MIN {
                    self.tracks.get_mut(&aid).expect("a").contact_t = t;
                    self.tracks.get_mut(&bid).expect("b").contact_t = t;
                    if cs.as_ref().map_or(true, |c| t - c.last > 0.3) {
                        let first = self.tracks[&aid].first_seen.unwrap_or(t).max(self.tracks[&bid].first_seen.unwrap_or(t));
                        cs = Some(Contact { first: t, last: t, deep: o_min, emerged: t - first < EMERGE_S, judged: false });
                    }
                    let c = cs.as_mut().expect("contact");
                    c.last = t;
                    c.deep = c.deep.max(o_min);
                    self.contact.insert(key, c.clone());
                    o_eff = c.deep;
                } else if cs.as_ref().is_some_and(|c| t - c.last <= AFTER_CONTACT_S) {
                    o_eff = cs.as_ref().expect("contact").deep;
                } else {
                    continue;
                }
                let cs = cs.expect("contact");
                let new_contact = t - cs.first <= NEW_CONTACT_S;
                if self.muted_until(MuteKey::Id(aid)) > t || self.muted_until(MuteKey::Id(bid)) > t {
                    continue;
                }
                let (a, b) = (&self.tracks[&aid], &self.tracks[&bid]);
                if !(Self::reliable(a, t) && Self::reliable(b, t)) {
                    continue;
                }
                let (dyn_a, dyn_b) = (dynm[&aid].clone(), dynm[&bid].clone());
                let (mut da, mut db) = (dyn_a.score, dyn_b.score);
                if cs.emerged {
                    da *= (dyn_a.kind == "sudden stop") as i32 as f64;
                    db *= (dyn_b.kind == "sudden stop") as i32 as f64;
                }
                let dyn_pair = 0.7 * da.max(db) + 0.3 * da.min(db);
                let (Some(va), Some(vb)) = (dyn_a.before, dyn_b.before) else { continue };
                let (sa, sb) = (a.pts[a.pts.len() - 1].size, b.pts[b.pts.len() - 1].size);
                if let Some(v) = self.views.back() {
                    if sa.min(sb) * self.det_side / v.w.max(v.h) < MIN_DET_PX {
                        continue;
                    }
                }
                let rel = norm([va[0] * sa - vb[0] * sb, va[1] * sa - vb[1] * sb]) / (sa * sb).sqrt();
                let closing = ramp(rel, 0.5, 1.5);
                let mut score = ramp(o_eff, OVERLAP_MIN, OVERLAP_FULL) * dyn_pair * (0.3 + 0.7 * closing);
                if !new_contact {
                    score *= OLD_CONTACT_PENALTY;
                }
                let (ca, cb) = (a.conf.unwrap_or(0.0), b.conf.unwrap_or(0.0));
                score *= 0.7 + 0.3 * ramp(ca.min(cb), MIN_TRACK_CONF, 0.6);
                let ubox = union(&a.bx, &b.bx);
                let pre_info: Vec<(i64, [f64; 2], f64)> = [(a, va), (b, vb)]
                    .iter()
                    .map(|(tr, v)| {
                        let mut older: Vec<f64> = tr.pts.iter().filter(|p| p.t <= t - RECENT_S).map(|p| p.aspect).collect();
                        if older.is_empty() {
                            older.push(tr.pts[tr.pts.len() - 1].aspect);
                        }
                        (tr.id, *v, np_median(&older))
                    })
                    .collect();
                let dq = self.hits.entry(key).or_default();
                if score >= thr {
                    dq.push_back((t, score, rel));
                }
                while dq.front().is_some_and(|h| t - h.0 > WINDOW_S) {
                    dq.pop_front();
                }
                if dq.len() >= need && !self.pending.iter().any(|p| p.key == vec![key.0, key.1]) {
                    let impact = dq.iter().map(|h| h.2).fold(f64::NEG_INFINITY, f64::max);
                    let mut reasons = vec![format!("new contact ({}% overlap)", pct(o_eff)), format!("closing speed {impact:.1} vehicle-lengths/s")];
                    for (id, k, d) in [(aid, dyn_a.kind, da), (bid, dyn_b.kind, db)] {
                        if !k.is_empty() && d >= 0.5 {
                            reasons.push(format!("#{id} {k}"));
                        }
                    }
                    let scores: Vec<f64> = dq.iter().map(|h| h.1).collect();
                    let pre = pre_info.into_iter().map(|(id, v, aspect)| (id, Pre { sb: norm(v), v, aspect })).collect();
                    let cand = Cand { key: vec![key.0, key.1], t0: t, bx: ubox, impact, reasons, pre, score: np_mean(&scores) };
                    dq.clear();
                    for tid in [key.0, key.1] {
                        self.muted.insert(MuteKey::Id(tid), t + COOLDOWN_S);
                    }
                    self.stats.candidates += 1;
                    if VERIFY_S <= 0.0 {
                        if let Some(alert) = self.emit(&cand, vec![], 0.0) {
                            out.push(alert);
                        }
                    } else {
                        self.pending.push(cand);
                    }
                }
            }
        }
        out.extend(self.swallowed(t));
        out.extend(self.verify(t));
        out
    }

    fn stranded(&mut self, tr: &Track, t: f64, boxes: &[(i64, BoxF)]) -> Vec<Alert> {
        let (tv, b) = (tr.last_seen, tr.bx);
        if self.views.is_empty() || self.degraded || self.muted_until(MuteKey::Id(tr.id)) > t {
            return vec![];
        }
        let last = self.views.back().expect("views");
        let (w, h, gw, gh) = (last.w, last.h, last.gw, last.gh);
        if !Self::reliable(tr, tv) || tv - tr.first_seen.unwrap_or(tv) < 1.0 {
            return vec![];
        }
        if b[0] < 0.02 * w || b[1] < 0.02 * h || b[2] > 0.98 * w || b[3] > 0.98 * h {
            return vec![];
        }
        if (b[2] - b[0]) * (b[3] - b[1]) < STRAND_AREA * w * h {
            return vec![];
        }
        let (Some(v), Some(v_end)) = (tr.velocity(tv - HIST_SECONDS, tv, 0.08), tr.velocity(tv - 0.5, tv, 0.08)) else { return vec![] };
        if norm(v).min(norm(v_end)) < STRAND_SPEED {
            return vec![];
        }
        if boxes.iter().any(|(_, bb)| overlap(&b, bb).0 >= 0.3) {
            return vec![];
        }
        let views: Vec<&View> = self.views.iter().collect();
        let here: Vec<usize> =
            (0..views.len()).filter(|&i| views[i].boxes.iter().any(|(id, bb)| *id == tr.id && overlap(&b, bb).0 >= 0.02)).collect();
        fn last9(v: Vec<&Vec<i16>>) -> Vec<&Vec<i16>> {
            let n = v.len();
            v.into_iter().skip(n.saturating_sub(9)).collect()
        }
        let mut empty: Vec<&Vec<i16>> = if here.is_empty() {
            vec![]
        } else {
            last9(views[..here[0]].iter().filter(|w| w.boxes.iter().all(|(_, bb)| overlap(&b, bb).0 < 0.02)).map(|w| &w.gray).collect())
        };
        let now_t = views[views.len() - 1].t;
        let ago = views.iter().rev().find(|w| now_t - w.t >= 0.4).map(|w| &w.gray);
        let vmin = norm(v).min(norm(v_end));
        let hit = !here.is_empty() && empty.len() < 3 && tv - tr.contact_t <= STRAND_HIT_S && vmin >= MIN_SPEED;
        if hit {
            empty = last9(views[..here[0]].iter().map(|w| &w.gray).collect());
        }
        let Some(ago) = ago else { return vec![] };
        if empty.len() < 3 {
            return vec![];
        }
        let now = &views[views.len() - 1].gray;
        let (fgh, fgw) = (gh as f64, gw as f64);
        let y0 = (b[1] * fgh / h) as usize;
        let y1 = ((b[3] * fgh / h).ceil() as usize).min(gh);
        let x0 = (b[0] * fgw / w) as usize;
        let x1 = ((b[2] * fgw / w).ceil() as usize).min(gw);
        let py = 2.max((y1.saturating_sub(y0)) / 2);
        let px = 2.max((x1.saturating_sub(x0)) / 2);
        let (wy0, wy1, wx0, wx1) = (y0.saturating_sub(py), (y1 + py).min(gh), x0.saturating_sub(px), (x1 + px).min(gw));
        let in_spot = |y: usize, x: usize| y >= y0 && y < y1 && x >= x0 && x < x1;
        let mut road = vec![0.0f64; gw * gh];
        let mut column = Vec::with_capacity(9);
        for y in wy0..wy1 {
            for x in wx0..wx1 {
                column.clear();
                column.extend(empty.iter().map(|e| e[y * gw + x] as f64));
                road[y * gw + x] = np_median(&column);
            }
        }
        let mut around = Vec::new();
        for y in wy0..wy1 {
            for x in wx0..wx1 {
                if !in_spot(y, x) {
                    around.push(now[y * gw + x] as f64 - road[y * gw + x]);
                }
            }
        }
        let light = np_median(&around);
        let (mut changed, mut moved, mut n) = (0usize, 0usize, 0usize);
        let (mut now_spot, mut road_spot) = (Vec::new(), Vec::new());
        for y in y0..y1 {
            for x in x0..x1 {
                let i = y * gw + x;
                n += 1;
                changed += ((now[i] as f64 - road[i] - light).abs() > STRAND_GRAY) as usize;
                moved += ((now[i] as f64 - ago[i] as f64).abs() > STRAND_GRAY) as usize;
                now_spot.push(now[i] as f64);
                road_spot.push(road[i]);
            }
        }
        let diff = changed as f64 / n as f64;
        let moving = moved as f64 / n as f64;
        let speed = norm(v);
        if hit {
            if diff < STRAND_HIT_DIFF || !self.claim(&b, &[tr.id], t) {
                return vec![];
            }
            let reasons = vec![
                format!("#{} vanished while touching a standing vehicle", tr.id),
                format!("no vehicle is recognised there any more, but {}% of the spot looks different from before it came", pct(diff)),
                format!("it was driving at {speed:.1} vehicle-lengths/s just before"),
            ];
            self.stats.solo += 1;
            self.events.push(format!("[stranded] {tv:6.2}s  {}", reasons.join("; ")));
            return vec![Alert {
                conf: (0.2 + diff).min(1.0), ids: vec![tr.id], bx: b, impact: speed,
                info: Info { t_event: tv, reasons, evidence: 1.0, degraded: false, kind: "collision", vru: tr.vru },
            }];
        }
        if np_std(&now_spot) < STRAND_TEXTURE * np_std(&road_spot).max(1.0) {
            return vec![];
        }
        if diff < STRAND_DIFF || moving > STRAND_STILL || !self.claim(&b, &[tr.id], t) {
            return vec![];
        }
        let reasons = vec![
            format!("#{} is no longer recognised as a vehicle, but something still lies where it vanished ({}% of the spot differs from the empty road)", tr.id, pct(diff)),
            "nothing there is moving".to_string(),
            format!("it was driving at {speed:.1} vehicle-lengths/s just before"),
        ];
        self.stats.solo += 1;
        self.events.push(format!("[stranded] {tv:6.2}s  {}", reasons.join("; ")));
        vec![Alert {
            conf: (0.45 + diff).min(1.0), ids: vec![tr.id], bx: b, impact: speed,
            info: Info { t_event: tv, reasons, evidence: 1.0, degraded: false, kind: "rollover or wreck", vru: tr.vru },
        }]
    }

    fn swallowed(&mut self, t: f64) -> Vec<Alert> {
        let mut out = Vec::new();
        let keys: Vec<(i64, i64)> = self.contact.keys().cloned().collect();
        for key in keys {
            for (v, s) in [(key.0, key.1), (key.1, key.0)] {
                let Some(cs) = self.contact.get(&key).cloned() else { continue };
                let (Some(vt), Some(st)) = (self.tracks.get(&v), self.tracks.get(&s)) else { continue };
                if cs.judged || st.last_seen != t || t - vt.last_seen < SWALLOW_S {
                    continue;
                }
                let tv = vt.last_seen;
                if tv - cs.last > 0.05 || tv - cs.first > NEW_CONTACT_S {
                    continue;
                }
                self.contact.get_mut(&key).expect("contact").judged = true;
                if self.degraded || self.muted_until(MuteKey::Id(v)).max(self.muted_until(MuteKey::Id(s))) > t || cs.emerged {
                    continue;
                }
                let (vt, st) = (&self.tracks[&v], &self.tracks[&s]);
                if !(Self::reliable(vt, tv) && Self::reliable(st, t)) {
                    continue;
                }
                let (Some(vv), Some(vs)) = (vt.velocity(tv - 0.3, tv, 0.08), st.velocity(tv - 0.3, tv, 0.08)) else { continue };
                if norm(vv) < MIN_SPEED {
                    continue;
                }
                let rel = norm([vv[0] - vs[0], vv[1] - vs[1]]);
                let area: Vec<(f64, f64)> = st.pts.iter().map(|p| (p.t, p.size * p.size / p.aspect.max(1.0 / p.aspect))).collect();
                let pre: Vec<f64> = area.iter().filter(|a| a.0 <= cs.first).map(|a| a.1).collect();
                let post: Vec<f64> = area.iter().filter(|a| a.0 > tv).map(|a| a.1).collect();
                if rel < SWALLOW_CLOSING || pre.len() < 3 || post.len() < 3 {
                    continue;
                }
                let grow = np_median(&post) / np_median(&pre);
                let third = 1.max(pre.len() / 3);
                let trend = np_median(&pre[pre.len() - third..]) / np_median(&pre[..third]);
                if !(SWALLOW_GROW <= grow && grow <= SWALLOW_MAX) || (trend - 1.0).abs() > SWALLOW_STEADY {
                    continue;
                }
                let ubox = union(&vt.bx, &st.bx);
                let why = vec![
                    format!("#{v} vanished at contact and was not seen again"),
                    format!("#{s}'s outline is {}% of its size before (it was steady until then: {}%)", pct(grow), pct(trend)),
                ];
                let score = 0.7 + 0.3 * ramp(vt.conf.unwrap_or(0.0).min(st.conf.unwrap_or(0.0)), MIN_TRACK_CONF, 0.6);
                let cand = Cand {
                    key: vec![key.0, key.1], t0: tv, bx: ubox, impact: rel, score, pre: vec![],
                    reasons: vec![format!("new contact ({}% overlap)", pct(cs.deep)), format!("closing speed {rel:.1} vehicle-lengths/s")],
                };
                for tid in [key.0, key.1] {
                    self.muted.insert(MuteKey::Id(tid), t + COOLDOWN_S);
                }
                self.stats.candidates += 1;
                if let Some(alert) = self.emit(&cand, why.clone(), 1.4) {
                    self.stats.verified += 1;
                    self.events.push(format!("[verified] {tv:6.2}s  vehicles ({}, {}): {}", key.0, key.1, why.join("; ")));
                    out.push(alert);
                }
            }
        }
        out
    }

    fn solo(&mut self, id: i64, t: f64) -> Vec<Alert> {
        let tr = &self.tracks[&id];
        let h: Vec<(f64, f64, f64)> = tr.motion.iter().cloned().collect();
        let Some(i) = h.iter().position(|q| q.0 >= t - 2.0) else { return vec![] };
        if h[i].0 > t - 1.9 || h[i].1 < SOLO_SPEED || self.muted_until(MuteKey::Solo(id)) > t {
            return vec![];
        }
        let (t0, v0) = (h[i].0, h[i].1);
        if tr.contact_t >= t0 {
            return vec![];
        }
        let drive: Vec<f64> = h.iter().filter(|q| t0 - 1.0 <= q.0 && q.0 < t0).map(|q| q.1).collect();
        if drive.len() < 3 || np_median(&drive) < 0.5 * SOLO_SPEED {
            return vec![];
        }
        let stop: Vec<f64> = h.iter().filter(|q| t0 < q.0 && q.0 <= t0 + SOLO_STOP_S).map(|q| q.1).collect();
        let rest: Vec<f64> = h.iter().filter(|q| q.0 > t0 + 1.0).map(|q| q.1).collect();
        let after: Vec<f64> = h.iter().filter(|q| t0 + 0.3 < q.0 && q.0 <= t0 + 1.3).map(|q| q.2).collect();
        let stop_min = stop.iter().cloned().fold(f64::INFINITY, f64::min);
        let rest_max = rest.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        if stop.len() < 4 || rest.len() < 3 || after.len() < 3 || stop_min > (1.0 - SOLO_DROP) * v0 || rest_max > SOLO_REST * v0 {
            return vec![];
        }
        let before: Vec<f64> = h.iter().enumerate().filter(|(k, _)| *k as i64 >= i as i64 - 8 && *k <= i).map(|(_, q)| q.2).collect();
        let older: Vec<f64> = h.iter().filter(|q| t0 - 0.9 <= q.0 && q.0 <= t0 - 0.45).map(|q| q.2).collect();
        let shape = (np_median(&after) / np_median(&before).max(1e-6) - 1.0).abs();
        if shape < SOLO_SHAPE + if self.degraded { 0.1 } else { 0.0 } || older.len() < 3 {
            return vec![];
        }
        if (np_median(&older) / np_median(&before).max(1e-6) - 1.0).abs() > SOLO_STEADY {
            return vec![];
        }
        let (bx, vru) = (tr.bx, tr.vru);
        self.muted.insert(MuteKey::Solo(id), t + COOLDOWN_S);
        if !self.claim(&bx, &[id], t) {
            return vec![];
        }
        self.stats.solo += 1;
        let reasons = vec![
            format!("#{id} stopped far harder than braking ({v0:.1} -> {stop_min:.1} vehicle-lengths/s within {SOLO_STOP_S} s)"),
            "and stayed there".to_string(),
            format!("its outline changed shape by {}% (spun, tipped, crumpled or merged with what it hit)", pct(shape)),
        ];
        self.events.push(format!("[solo]     {t0:6.2}s  {}", reasons.join("; ")));
        let degraded = self.degraded;
        vec![Alert {
            conf: (0.45 + shape).min(1.0) * if degraded { 0.9 } else { 1.0 }, ids: vec![id], bx, impact: v0,
            info: Info { t_event: t0 + 0.3, reasons, evidence: 1.0, degraded, kind: "single-vehicle crash", vru },
        }]
    }

    fn claim(&mut self, b: &BoxF, ids: &[i64], t: f64) -> bool {
        self.recent.retain(|r| t - r.0 <= COOLDOWN_S);
        let tracks = &self.tracks;
        let clash = self.recent.iter().any(|(_, rb, rids)| {
            overlap(b, rb).0 >= 0.3
                || ids.iter().any(|i| rids.contains(i))
                || rids.iter().any(|i| tracks.get(i).is_some_and(|tr| overlap(b, &tr.bx).0 >= 0.3))
        });
        if clash {
            return false;
        }
        self.recent.push((t, *b, ids.to_vec()));
        true
    }

    pub fn idle(&mut self, t: f64) -> bool {
        self.recent.retain(|r| t - r.0 <= COOLDOWN_S);
        !(!self.tracks.is_empty() || !self.pending.is_empty() || !self.muted.is_empty() || !self.recent.is_empty()
            || !self.movers.is_empty() || self.views.iter().any(|w| w.boxes.iter().any(|(i, _)| *i >= 0)))
    }

    /// Changed, motionless picture points around an accident (debris), or None when it cannot tell.
    pub fn debris(&self, b: &BoxF, t_event: f64) -> Option<i64> {
        let views: Vec<&View> = self.views.iter().collect();
        let before_all: Vec<&View> = views.iter().filter(|w| w.t <= t_event - 0.4).cloned().collect();
        let before: Vec<&View> = before_all.iter().skip(before_all.len().saturating_sub(5)).cloned().collect();
        if before.len() < 3 || views.len() < 2 || views[views.len() - 2].t <= before[before.len() - 1].t {
            return None;
        }
        let last = views[views.len() - 1];
        let prev = views[views.len() - 2];
        let (gw, gh) = (last.gw, last.gh);
        let (sx, sy) = (gw as f64 / last.w, gh as f64 / last.h);
        let (px, py) = (0.5 * (b[2] - b[0]), 0.5 * (b[3] - b[1]));
        let mut look = vec![false; gw * gh];
        let rect = |x1: f64, y1: f64, x2: f64, y2: f64| -> (usize, usize, usize, usize) {
            let ya = (y1 * sy).max(0.0) as usize;
            let yb = (((y2 * sy) as i64 + 1).max(0) as usize).min(gh);
            let xa = (x1 * sx).max(0.0) as usize;
            let xb = (((x2 * sx) as i64 + 1).max(0) as usize).min(gw);
            (ya, yb, xa, xb)
        };
        let (ya, yb, xa, xb) = rect(b[0] - px, b[1] - py, b[2] + px, b[3] + py);
        for y in ya..yb {
            for x in xa..xb {
                look[y * gw + x] = true;
            }
        }
        for w in before.iter().chain(views[views.len() - 2..].iter()) {
            for (_, bb) in &w.boxes {
                let (mx, my) = (DEBRIS_PAD * (bb[2] - bb[0]), DEBRIS_PAD * (bb[3] - bb[1]));
                let (ya, yb, xa, xb) = rect(bb[0] - mx, bb[1] - my, bb[2] + mx, bb[3] + my);
                for y in ya..yb {
                    for x in xa..xb {
                        look[y * gw + x] = false;
                    }
                }
            }
        }
        let mut count = 0i64;
        let mut column = Vec::with_capacity(5);
        for i in 0..gw * gh {
            if !look[i] {
                continue;
            }
            column.clear();
            column.extend(before.iter().map(|w| w.gray[i] as f64));
            let road = np_median(&column);
            let now = last.gray[i] as f64;
            if (now - road).abs() > DEBRIS_DIFF && (now - prev.gray[i] as f64).abs() < DEBRIS_DIFF / 2.0 {
                count += 1;
            }
        }
        Some(count)
    }

    pub fn scan_due(&mut self, t: f64) -> bool {
        let due = t >= self.next_scan.unwrap_or(t);
        if due {
            self.next_scan = Some(t + DMG_EVERY_S - 1e-3);
        }
        due
    }

    /// Whether a damage-model look can matter now. damage_scan() alerts only where a tracked vehicle lost >= DMG_BRAKE of
    /// its speed within the last DMG_BRAKE_S, so with no such brake (and no site still being judged) a look is wasted
    /// GPU time. The first look still happens (it starts the DMG_GRACE_S clock).
    pub fn damage_wanted(&self, t: f64) -> bool {
        self.scan_start.is_none()
            || self.tracks.values().any(|tr| tr.braked.1 >= DMG_BRAKE && t - tr.braked.0 <= DMG_BRAKE_S)
            || self.sites.iter().any(|s| !s.done && t - s.last <= DMG_FORGET_S)
    }

    /// boxes: (x1, y1, x2, y2, conf, level 1-4) = damaged vehicles the damage model sees in this frame.
    pub fn damage_scan(&mut self, t: f64, boxes: &[(f64, f64, f64, f64, f64, i64)]) -> Vec<Alert> {
        if self.scan_start.is_none() {
            self.scan_start = Some(t);
        }
        self.scans.push_back(t);
        while self.scans.front().is_some_and(|s| t - s > DMG_WINDOW_S) {
            self.scans.pop_front();
        }
        for &(x1, y1, x2, y2, conf, level) in boxes {
            if conf < DMG_KEEP_CONF {
                continue;
            }
            let b = [x1, y1, x2, y2];
            let mut best: Option<usize> = None;
            for (k, s) in self.sites.iter().enumerate() {
                if best.map_or(true, |bi| overlap(&b, &s.bx).1 > overlap(&b, &self.sites[bi].bx).1) {
                    best = Some(k);
                }
            }
            let idx = match best {
                Some(k) if overlap(&b, &self.sites[k].bx).1 >= DMG_SITE_IOU => {
                    let s = &self.sites[k];
                    if conf < DAMAGE_CONF_MIN
                        && (s.peak < DMG_PEAK_CONF || self.views.is_empty() || (x2 - x1).max(y2 - y1) < DMG_KEEP_SIZE * self.views.back().expect("views").w)
                    {
                        continue;
                    }
                    k
                }
                _ => {
                    if conf < DAMAGE_CONF_MIN {
                        continue;
                    }
                    self.sites.push(Site { bx: b, first: t, last: t, hits: VecDeque::new(), done: false, level: 0, peak: 0.0 });
                    self.sites.len() - 1
                }
            };
            let s = &mut self.sites[idx];
            if t - s.last > DMG_GAP_S && !s.done {
                s.first = t;
            }
            s.bx = b;
            s.last = t;
            s.peak = s.peak.max(conf);
            s.hits.push_back((t, (b[0] + b[2]) / 2.0, (b[1] + b[3]) / 2.0, (b[2] - b[0]).max(b[3] - b[1]).max(1.0), conf, level));
        }
        let mut out = Vec::new();
        self.sites.retain(|s| t - s.last <= DMG_FORGET_S);
        for si in 0..self.sites.len() {
            {
                let s = &mut self.sites[si];
                while s.hits.front().is_some_and(|h| t - h.0 > DMG_WINDOW_S) {
                    s.hits.pop_front();
                }
                if s.hits.is_empty() {
                    continue;
                }
                let mut votes: IndexMap<i64, f64> = IndexMap::new();
                for q in &s.hits {
                    *votes.entry(q.5).or_insert(0.0) += q.4;
                }
                s.level = best_vote(&votes);
            }
            let s = self.sites[si].clone();
            let h = &s.hits;
            if s.done || self.scans.len() < DMG_MIN_SCANS || (h.len() as f64) < DMG_SHARE * self.scans.len() as f64 {
                continue;
            }
            let (h0, hl) = (h[0], h[h.len() - 1]);
            let drift = (hl.1 - h0.1).hypot(hl.2 - h0.2) / hl.3 / (hl.0 - h0.0).max(1e-6);
            let (cx, cy, t_rest) = (hl.1, hl.2, h0.0 + 0.3);
            let passing: HashSet<i64> = self.movers.iter().filter(|m| m.0 > t_rest).map(|m| m.5).collect();
            let came: Vec<(f64, f64, f64, f64, f64, i64)> = self
                .movers
                .iter()
                .filter(|m| s.first - DMG_MOVER_S <= m.0 && m.0 <= t_rest && (m.1 - cx).hypot(m.2 - cy) <= m.3.max(hl.3) * (1.0 + m.4 * (s.first - m.0).max(0.0)))
                .cloned()
                .collect();
            let reach: Vec<_> = came.iter().filter(|m| !passing.contains(&m.5)).cloned().collect();
            if drift > DMG_STILL || (DMG_WAIT && !came.is_empty() && reach.is_empty()) {
                continue;
            }
            self.sites[si].done = true;
            if reach.is_empty() || s.first - self.scan_start.unwrap_or(t) < DMG_GRACE_S {
                continue;
            }
            let confs: Vec<f64> = h.iter().map(|q| q.4).collect();
            let conf = np_mean(&confs) * if self.degraded { 0.9 } else { 1.0 };
            let ids: Vec<i64> = self.tracks.values().filter(|tr| tr.last_seen >= t - 0.2 && overlap(&tr.bx, &s.bx).0 >= 0.5).map(|tr| tr.id).collect();
            if conf < ALERT_CONF_MIN {
                continue;
            }
            let at: Vec<&Track> = self.tracks.values().filter(|tr| overlap(&tr.bx, &s.bx).0 >= 0.3).collect();
            let hardest = at.iter().filter(|tr| t - tr.braked.0 <= DMG_BRAKE_S).map(|tr| tr.braked.1).fold(0.0, f64::max);
            if hardest < DMG_BRAKE {
                let sliding = at.iter().any(|tr| tr.motion.back().is_some_and(|m| t - m.0 <= 0.3 && m.1 >= 0.5 * MIN_SPEED));
                if DMG_WAIT && sliding {
                    self.sites[si].done = false;
                    continue;
                }
                self.events.push(format!("[damage]   {:6.2}s  looks like a crash scene to the trained model, but no vehicle there stopped hard: ignored", s.first));
                continue;
            }
            if self.recent.iter().any(|r| t - r.0 <= COOLDOWN_S) {
                self.events.push(format!(
                    "[damage]   {:6.2}s  damaged vehicle at rest: part of the accident already reported (severity updated)",
                    s.first
                ));
                continue;
            }
            self.claim(&s.bx, &ids, t);
            let speed = reach.iter().map(|m| m.4).fold(f64::NEG_INFINITY, f64::max);
            self.stats.damage += 1;
            let first = if s.level != 0 {
                format!("vehicle visibly damaged ({}, ", severity_name(s.level).to_lowercase())
            } else {
                "crash scene recognised (".to_string()
            };
            let reasons = vec![
                format!("{first}{} of {} looks by the trained model)", h.len(), self.scans.len()),
                format!("it was driving at {speed:.1} vehicle-lengths/s just before"),
                "now at rest".to_string(),
            ];
            self.events.push(format!("[damage]   {:6.2}s  {}", s.first, reasons.join("; ")));
            let vru = ids.iter().any(|i| self.tracks.get(i).is_some_and(|tr| tr.vru));
            out.push(Alert { conf, ids, bx: s.bx, impact: speed, info: Info { t_event: s.first, reasons, evidence: 1.0, degraded: self.degraded, kind: "crash scene", vru } });
        }
        out
    }

    fn emit(&mut self, cand: &Cand, extra: Vec<String>, evidence: f64) -> Option<Alert> {
        let factor = if self.degraded { 0.9 } else { 1.0 } * (0.85 + 0.15 * (evidence / 2.0).min(1.0));
        let conf = (cand.score * factor).min(1.0);
        let key = format!("({})", cand.key.iter().map(|k| k.to_string()).collect::<Vec<_>>().join(", "));
        if conf >= ALERT_CONF_MIN && !self.claim(&cand.bx, &cand.key, cand.t0) {
            self.events.push(format!("[merged]   {:6.2}s  vehicles {key}: same area as an accident already reported", cand.t0));
            return None;
        }
        if conf < ALERT_CONF_MIN {
            self.stats.rejected += 1;
            self.events.push(format!("[rejected] {:6.2}s  vehicles {key}: confidence {conf:.2} below {ALERT_CONF_MIN}", cand.t0));
            return None;
        }
        let mut reasons = cand.reasons.clone();
        reasons.extend(extra);
        let vru = cand.key.iter().any(|i| self.tracks.get(i).is_some_and(|tr| tr.vru));
        Some(Alert {
            conf, ids: cand.key.clone(), bx: cand.bx, impact: cand.impact,
            info: Info { t_event: cand.t0, reasons, evidence, degraded: self.degraded, kind: "collision", vru },
        })
    }

    fn verify(&mut self, t: f64) -> Vec<Alert> {
        let (mut out, mut keep) = (Vec::new(), Vec::new());
        let pending = std::mem::take(&mut self.pending);
        for p in pending {
            if t - p.t0 < VERIFY_S {
                keep.push(p);
                continue;
            }
            let (mut ev, mut why, mut recovered) = (0.0f64, Vec::<String>::new(), Vec::<i64>::new());
            for (tid, pre) in &p.pre {
                let tr = match self.tracks.get(tid) {
                    Some(tr) if t - tr.last_seen <= 0.5 => tr,
                    _ => {
                        ev += 0.4;
                        why.push(format!("#{tid} lost right after contact"));
                        continue;
                    }
                };
                let post = tr.velocity(t - 0.5, t, 0.08);
                if let Some(post) = post {
                    let sp = norm(post);
                    if sp - pre.sb >= JERK_LO {
                        ev += 1.0;
                        why.push(format!("#{tid} suddenly pushed ({:.1} -> {sp:.1} vehicle-lengths/s)", pre.sb));
                    } else if pre.sb >= MIN_SPEED {
                        let mut bounce = 0.0;
                        if sp >= 0.5 * MIN_SPEED {
                            bounce = ((post[0] * pre.v[0] + post[1] * pre.v[1]) / (sp * pre.sb)).clamp(-1.0, 1.0).acos().to_degrees();
                        }
                        if sp <= POST_SLOW_FRAC * pre.sb {
                            ev += 1.0;
                            why.push(format!("#{tid} slowed to {}% of its pre-impact speed", pct(sp / pre.sb)));
                        } else if bounce >= BOUNCE_DEG {
                            ev += 1.0;
                            why.push(format!("#{tid} knocked off course ({bounce:.0} degree change of direction)"));
                        } else if sp >= RECOVER_FRAC * pre.sb {
                            recovered.push(*tid);
                        }
                    }
                }
                let seg: Vec<&Pt> = tr.pts.iter().filter(|q| q.t >= p.t0).collect();
                if seg.len() >= 3 {
                    let shapes: Vec<f64> = seg.iter().map(|q| q.aspect).collect();
                    let shape = np_median(&shapes);
                    if (shape / pre.aspect.max(1e-6) - 1.0).abs() >= ORIENT_CHANGE && tr.edge_t < p.t0 - HIST_SECONDS {
                        ev += 1.0;
                        why.push(format!("#{tid} changed orientation/shape"));
                    }
                    let steps: Vec<f64> = (0..seg.len() - 1)
                        .filter(|&k| seg[k + 1].t - seg[k].t <= 0.2)
                        .map(|k| (seg[k + 1].cx - seg[k].cx).hypot(seg[k + 1].cy - seg[k].cy) / seg[k].size.max(1.0))
                        .collect();
                    if steps.iter().cloned().fold(f64::NEG_INFINITY, f64::max) > JUMP_LEN {
                        ev += 0.4;
                        why.push(format!("#{tid} abrupt displacement"));
                    }
                }
            }
            let key = format!("({})", p.key.iter().map(|k| k.to_string()).collect::<Vec<_>>().join(", "));
            if ev >= 1.0 {
                if let Some(alert) = self.emit(&p, why.clone(), ev) {
                    self.stats.verified += 1;
                    out.push(alert);
                    self.events.push(format!("[verified] {:6.2}s  vehicles {key}: {}", p.t0, why.join("; ")));
                    continue;
                }
            } else {
                let note = if recovered.is_empty() { "no abnormal behavior after contact" } else { "vehicles resumed normal speed" };
                self.stats.rejected += 1;
                self.events.push(format!("[rejected] {:6.2}s  vehicles {key}: {note}", p.t0));
            }
            for tid in &p.key {
                self.muted.insert(MuteKey::Id(*tid), t + REJECT_MUTE_S);
            }
        }
        self.pending = keep;
        out
    }

    /// Severity of a flagged accident -> (level 0-4, damage level, impact level, vehicles involved).
    pub fn severity(&self, ids: &[i64], bx: &BoxF, impact: f64, seen_dmg: i64, t: f64) -> (i64, i64, i64, usize) {
        let involved: Vec<&Track> =
            self.tracks.values().filter(|tr| ids.contains(&tr.id) || (tr.last_seen == t && overlap(&tr.bx, bx).0 >= 0.5)).collect();
        let dmg = involved
            .iter()
            .map(|tr| tr.dmg)
            .chain(self.sites.iter().filter(|s| !s.hits.is_empty() && overlap(&s.bx, bx).0 >= 0.3).map(|s| s.level))
            .chain(std::iter::once(seen_dmg))
            .max()
            .unwrap_or(0);
        let imp = 1 + IMPACT_BINS.iter().filter(|&&b| impact >= b).count() as i64;
        let mut level = if imp == 1 { imp } else if dmg != 0 { dmg } else { imp };
        if involved.len() >= 3 {
            level = (level + 1).min(4);
        }
        (level, dmg, imp, involved.len())
    }
}

/// Python's f"{x:.0%}": x as a whole percentage, without the % sign.
fn pct(x: f64) -> String {
    format!("{:.0}", x * 100.0)
}

/// Medical dispatch priority of an alert -> (1 IMMEDIATE / 2 URGENT / 3 CHECK, why).
pub fn triage(kind: &str, vru: bool, level: i64) -> (i64, &'static str) {
    if vru {
        return (1, "motorcycle or bicycle rider involved (unprotected)");
    }
    if kind == "rollover or wreck" {
        return (1, "vehicle overturned or wrecked (occupants may be trapped)");
    }
    if level >= 3 {
        return (1, "high-speed impact or heavy damage");
    }
    if level == 2 {
        return (2, "moderate impact or damage, injuries likely");
    }
    (3, "light impact or minor damage, probably damage only: confirm on camera")
}

#[allow(dead_code)]
pub fn medical_name(p: i64) -> &'static str {
    match p {
        1 => "IMMEDIATE",
        2 => "URGENT",
        _ => "CHECK",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numpy_sum_matches_pairwise_grouping() {
        let a: Vec<f64> = (0..20).map(|i| 0.1 * i as f64).collect();
        assert!((np_sum(&a) - 19.0).abs() < 1e-12);
        assert_eq!(np_median(&[3.0, 1.0, 2.0, 10.0]), 2.5);
    }

    #[test]
    fn overlap_and_ramp() {
        assert_eq!(overlap(&[0.0, 0.0, 10.0, 10.0], &[5.0, 0.0, 15.0, 10.0]), (0.5, 50.0 / 150.0));
        assert_eq!(ramp(5.0, 0.0, 10.0), 0.5);
    }

    #[test]
    fn triage_order() {
        assert_eq!(triage("collision", true, 1).0, 1);
        assert_eq!(triage("collision", false, 2).0, 2);
        assert_eq!(triage("collision", false, 1).0, 3);
    }
}
