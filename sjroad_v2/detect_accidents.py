"""detect_accidents.py - YOLO + ByteTrack vehicle tracking + accident detection, in one file.

    python detect_accidents.py test_video.mp4
    python detect_accidents.py crash.mp4 --save out.mp4
    python detect_accidents.py crash.mp4 --weights yolo26s.pt --conf 0.15
    python detect_accidents.py crash.mp4 --speed 0.5       # slow motion (default 1 = real time, 0 = max speed)
    python detect_accidents.py "rtsp://user:pass@ip:554/stream"
    python detect_accidents.py crash.mp4 --no-show          # headless batch run (no window, max speed)
    python evaluate.py                                      # hit rate / false alarms on the labeled clips (labels.csv)

How an alert is decided (every step is a guard against false alarms):
  1. Per vehicle: speed, sudden stop / sudden speed-up / sudden turn, tracking age and detection confidence.
  2. Per vehicle pair: new contact + overlap + closing speed, persisting over several frames.
  3. Verification: ~1 s after a suspected collision, check post-collision behavior (slowdown, orientation change,
     displacement). Vehicles that carry on normally are NOT an accident.
  4. Single vehicle: a vehicle that was driving steadily, then stops far harder than braking, stays there, and whose
     box changes shape while doing so (spun, tipped, crumpled, merged with what it hit) is an accident without any
     second vehicle: pole, wall, or a motorcycle / pedestrian the detector never saw.
  5. Conditions: night / blur / camera shake make the thresholds stricter or pause crash scoring; a scene cut
     (compilation edit, camera switch) wipes all tracking history so tracks never jump between views.
  6. Trained model (--damage-weights, default accident.pt, optional) looks at every 5th frame: accident.pt marks
     crash scenes (trained on public traffic-camera crash frames). Where a vehicle was driving and such a mark then
     appears and stays, at rest, at the same spot, that is an accident too - also when the tracker lost the vehicles
     at impact or only one is involved. "--damage-weights accident.pt,damage.pt" adds the damage-level model, which
     sets severity from visible damage but flags parked cars too and scored worse on the test clips.
     A stock COCO model does the tracking (cars / motorcycles / buses / trucks). Do NOT use accident.pt or damage.pt
     as --weights: their datasets have no motorcycles, buses or trucks.
Shows an "ACCIDENT DETECTED - SEVERITY: ..." banner + box for 10 s when it flags a crash, and saves a snapshot +
a JSON line per alert in incidents/ (--incidents ''  to turn off). Q quits.
Works best with a FIXED camera (CCTV style). A moving/dashcam view breaks the speed logic.
"""
import argparse
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
from collections import deque
from pathlib import Path

import cv2
import numpy as np

T0 = time.perf_counter()


def log(msg):
    print(f"[{time.perf_counter() - T0:5.1f}s] {msg}", flush=True)


def load_yolo(weights, **opts):
    """-> (model, predict/track options). torch + ultralytics are imported HERE, not at the top, so importing this file
    for tests or evaluate.py replays takes a second and needs no GPU memory."""
    if "torch" not in sys.modules:
        log("loading torch + ultralytics (slowest on the very first run after install)...")
    import torch
    import ultralytics
    mps = getattr(torch.backends, "mps", None)
    device = "cuda:0" if torch.cuda.is_available() else "mps" if mps and mps.is_available() else "cpu"   # mps: a Mac's GPU
    opts = dict(opts, device=device, verbose=False)
    if device.startswith("cuda"):                       # half precision: ~2x faster on the GPU, same detections
        new = tuple(int(p) for p in ultralytics.__version__.split(".")[:3] if p.isdigit()) >= (8, 4, 80)
        opts.update({"quantize": 16} if new else {"half": True})
    where = torch.cuda.get_device_name(0) if device.startswith("cuda") else "the Mac's GPU (MPS)" if device == "mps" else "CPU (CUDA not available!)"
    log(f"{weights} on {where}")
    return ultralytics.YOLO(weights), opts


def load_damage_model(weights, imgsz=640):
    """-> (model, options, {class id: damage level}) of the trained damage model, or None if there is none."""
    if not weights or not Path(weights).exists():
        log(f"no damage model ({weights or 'off'}): crashes are judged from vehicle motion only. "
            "Train one with dataset_tools.py and pass --damage-weights path/to/best.pt")
        return None
    model, opts = load_yolo(weights, conf=DMG_SCAN_CONF, imgsz=imgsz)
    levels = {c: DAMAGE_LEVELS[n] for c, n in model.names.items() if n in DAMAGE_LEVELS}
    if not levels:
        log(f"{weights} has no damage classes ({', '.join(DAMAGE_LEVELS)}): ignoring it")
        return None
    log(f"{weights} marks: " + ", ".join(model.names[c] + (f" (={SEVERITY_NAMES[l]})" if l else "") for c, l in levels.items()))
    return model, opts, levels


def damage_boxes(model, opts, levels, frame):
    """Damaged vehicles the damage model sees in one frame -> [(x1, y1, x2, y2, conf, level), ...]"""
    data = model.predict(frame, **opts)[0].boxes.data.cpu().numpy()
    return [(*d[:4], float(d[4]), levels[int(d[5])]) for d in data if int(d[5]) in levels]


def small_gray(frame):
    """-> (320x180 grey picture, frame width, frame height): the 'view' AccidentEngine.update() takes, so it can check
    whether something is still lying where a vehicle vanished (see _stranded)."""
    g = cv2.cvtColor(cv2.resize(frame, (320, 180), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    return cv2.GaussianBlur(g, (3, 3), 0), frame.shape[1], frame.shape[0]

# ---- detector settings --------------------------------------------------------
WEIGHTS = "yolo11s.pt"      # yolo11n.pt = faster, less accurate
CLASSES = [0, 2, 3, 5, 7]   # COCO ids: person (riders only, see RIDER_CLS), car, motorcycle, bus, truck
CONF = 0.35
IMGSZ = 640

# ---- accident tuning (STARTING values - adjust on your own footage) --------------
MIN_SPEED = 0.8        # vehicle-lengths/sec a vehicle must be moving before impact to count
DECEL_HI = 0.65        # fraction of speed lost within RECENT_S that counts as a full "sudden stop"
TURN_LO, TURN_HI = 30.0, 70.0   # degrees of sudden heading change (partial .. full signal)
DECEL_RATE_LO, DECEL_RATE_HI = 3.0, 8.0   # braking harder than this (vehicle-lengths/s per second) is crash-like:
                       # ordinary hard braking is about 1 g = ~2-5 depending on camera angle, a crash stop is far harder
JERK_LO, JERK_HI = 1.0, 2.5     # sudden speed-UP (vehicle-lengths/s gained) = a car shoved by a rear-end hit
OVERLAP_MIN = 0.10     # how much two boxes must overlap (fraction of the smaller box) to matter
OVERLAP_FULL = 0.20    # overlap at which contact counts fully (shallower contact scores proportionally less)
AFTER_CONTACT_S = 0.6  # keep judging a pair this long AFTER their boxes separate (a shoved car moves away fast)
PAIR_THRESH = 0.55     # score (0..1) a vehicle pair needs in one frame to count as a "hit"
WINDOW_S, MIN_HITS = 1.2, 3     # need MIN_HITS hits inside WINDOW_S seconds to raise a candidate
COOLDOWN_S = 20.0      # vehicles in a reported crash are muted this long (stops pile-up spam)
HIST_SECONDS = 2.0     # how much track history is kept
RELINK_S = 0.8         # a vehicle that vanishes while touching another can be re-matched to a NEW tracker id within this
RELINK_DIST = 1.0      # ...if the new box appears within this many vehicle-sizes of where it vanished
DYN_HOLD_S = 0.4       # a vehicle's strongest 'sudden change' signal is held this long (the raw signal only peaks ~0.1 s)
RECENT_S = 0.25        # reaction window: compares the last 0.25 s of motion with the ~1.2 s before it
                       # (smaller = reacts faster to vehicles whose track vanishes at impact, e.g. motorcycles)

RIDER_CLS = 0          # COCO 'person'. A motorcyclist coming towards the camera is labelled 'person' and the motorcycle
                       # is no longer found (test_video_6: the 0.8 s before impact). The tracker keeps the same id, so a
                       # person box counts while its track has been a vehicle before; every other person is ignored

TWO_WHEEL_CLS = {1, 3}  # COCO bicycle, motorcycle. With RIDER_CLS: unprotected road users -> highest medical priority

# ---- pedestrians (per camera, off by default: --pedestrians, or "pedestrians": true in camera_profiles.json) ----
# A vehicle hits a person on foot: a MOVING vehicle's box covers part of a person's box with their feet at the same
# depth (a car passing in front of someone further back has its bottom well below their feet), and in the next
# PED_JUDGE_S the person goes down (box turns from tall to wide and stays) or is thrown (sudden speed), backed by a
# second sign (the vehicle stopped hard, or both). A car braking for someone, or someone getting into a jeepney,
# shows neither and is ignored. People riding a two-wheeler stay riders (see RIDER_CLS).
PED_OVERLAP = 0.25     # share of the person's box the vehicle's box must cover
PED_FEET = 0.35        # their feet within this many vehicle-heights of the vehicle's bottom edge (same depth)
PED_JUDGE_S = 2.5      # judged this long after contact
PED_UPRIGHT = 0.75     # before contact the person stood: box width/height at most this (walking adult ~0.4)
PED_DOWN = 1.1         # after: width/height at least this in most looks = lying on the road
PED_THROWN = 2.5       # after: moving at least this many body-lengths/s...
PED_THROWN_X = 2.5     # ...and this many times faster than they walked before, in the vehicle's direction (within
PED_THROWN_ANGLE = 60  # this many degrees) and no faster than PED_THROWN_MAX times the vehicle itself (in pixels): a
PED_THROWN_MAX = 1.3   # person is thrown by the vehicle, never ahead of it (a faster jump is the tracker swapping boxes)
PED_STOP = 0.6         # the vehicle lost at least this share of its speed within SOLO_STOP_S, near the contact
PED_RIDER_SHARE = 0.3  # a person whose box sat on a two-wheeler's in this share of looks is a rider, not a pedestrian

# ---- swallowed at impact: a vehicle's track ends the moment it touches another one (no frames left to score) ----
SWALLOW_S = 1.0        # judged this long after it vanished: it must not have been seen again...
SWALLOW_CLOSING = 1.5  # ...the two were closing at least this fast (vehicle-lengths/s)...
SWALLOW_GROW = 1.25    # ...and the other vehicle's box (area) has been this much bigger since: the wreck is inside it.
                       # On the 16 test clips a fast vehicle vanishing at contact WITHOUT a crash gives <= 1.06, the
                       # crash (test_video_6, motorcycle into a car) 1.41

SWALLOW_STEADY = 0.10  # ...while it kept its size (within this share) BEFORE the contact, and has not more than doubled
SWALLOW_MAX = 2.0      # since: a truck driving towards the camera grows in the picture all by itself. Trucks passing
                       # small cars on freeway cameras: 16-83 % growth before the contact and 212-405 % after;
                       # test_video_6: 5 % before, 141 % after

# ---- stranded: the detector stops recognising a vehicle (on its side, upside down), but it is still lying there ----
# Judged when a track is dropped (1.5 s after its last box), against small grey pictures of the scene (small_gray).
STRAND_SPEED = 0.3     # the vehicle was driving at least this fast (vehicle-lengths/s, over its last 2 s)...
STRAND_DIFF = 0.5      # ...this share of the spot where it vanished looks different from the empty road as it was
                       # BEFORE the vehicle got there. On the 16 test clips: the tipped truck (test_video_2) 0.72, every
                       # other spot that is big enough and at rest <= 0.29 (a vehicle that drove on leaves ~0)...
STRAND_STILL = 0.15    # ...and less than this share of the spot changed in the last ~0.5 s: what lies there is at rest
STRAND_TEXTURE = 1.4   # ...the spot shows this much more contrast (std of grey levels) than the empty road did: an object
                       # lies on it. Without this, "different from the road" also fires when the reference pictures held
                       # an undetected car and the spot is bare NOW. Normal traffic (57 min): <= 1.17, the tipped truck 1.7
STRAND_AREA = 0.0026   # the spot must cover at least this share of the picture (less = a few pixels: dust, noise)
STRAND_GRAY = 18       # grey levels (0-255) a pixel must differ by to count as changed
# Under a dark night sky the single-vehicle PICTURE checks (trained model "crash scene", "rollover or wreck") are not
# trusted; collisions between vehicles are judged as always. Live CAM-009 at a floodlit gate in Batangas raised such
# false alarms on 30 Nov 2026 (cars stopping, a car lost in headlight glare). Median grey of the top fifth of the
# small views (160x90) over the 5 s before the alert: 35 and 40 there; 55 (once) and 78-157 at every real crash-scene,
# rollover and single-vehicle catch in labels.csv. Mean brightness does not show this night: floodlights and
# headlights keep the picture bright. Sharpness did not separate (real crashes as soft as 75, false alarms 56-149).
NIGHT_SKY = 48          # median grey of the top fifth of the picture below this = dark night sky
# The same checks are not trusted in heavy glare either: a soft lens or dirty cover (astigmatism) blooms every
# headlight and lamp into a large white blob. Live CAM-009 street view, 30 Nov 2026: 4 such blooms and 4.5-5.5% of the
# picture saturated over the 5 s before its two "crash scene" false alarms; every real picture catch in labels.csv had
# at most 3 blooms and at most 3.9% saturated. Both must hold. Thin margin, measured on 2 false alarms: re-check
# with more clips.
# A crowded street (many vehicles, mostly motorcycles and tricycles, stopping and weaving close together) looks like
# "contact, then a sudden stop" all the time. Live CAM-010 (Davao, YouTube) raised 72 false alarms in one night, 30 Nov
# to 1 Dec 2026, all answered "false alarm" in the dashboard: median 14 vehicles in view, 62% two-wheelers. Every real
# catch in labels.csv had at most 11 vehicles in view, and the busiest were mostly cars. In a crowded scene the picture
# checks (crash scene, rollover, single-vehicle) are not trusted and a collision must be very clear.
CROWD_VEHICLES = 12        # median vehicles in view over the last 5 s at or above this = crowded...
CROWD_BUSY, CROWD_TWO = 8, 0.5   # ...or at least this many, at least this share of them two-wheelers
CROWD_COLLISION = 0.9      # in a crowded scene a collision alert needs at least this confidence
GLARE_BLOOMS = 4        # median count of saturated blobs (>= 0.4% of the picture each) at or above this...
GLARE_SAT_PCT = 4.3     # ...and median share (%) of saturated pixels (>= 235 grey) at or above this = glare blooms
VIEW_EVERY_S, VIEW_KEEP_S = 0.2, 8.0   # one small grey picture per 0.2 s is kept for 8 s
STRAND_HIT_S = 0.5     # ...OR it drove (>= MIN_SPEED) into a vehicle that stood there all along, so there are no pictures
STRAND_HIT_DIFF = 0.7  # of the empty road: it was touching another vehicle this soon before it vanished, and this share
                       # of the spot looks different from BEFORE IT CAME. What is left may still move (dust, smoke) and
                       # be plain. test_video_10 (truck into a parked car, both lost in the dust): 0.81; vehicles that
                       # vanish like this in 57 min of normal traffic: <= 0.08 (without the two conditions: <= 0.60)

# ---- false-alarm guards ---------------------------------------------------------
MIN_TRACK_AGE_S = 0.5  # a vehicle must be tracked this long before it can count (kills flickering ghosts: shadows, reflections)
MIN_TRACK_CONF = 0.30  # average detection confidence below this = unreliable vehicle, ignored for crash scoring
DYN_SPAN_S = 0.4       # the "speed before" must be measured over at least this long. A new track's first boxes are still
                       # settling (a bus box grew from 160 to 270 px in 0.15 s), which reads as speed, then as a sudden stop.
                       # Narrow: results are the same for 0.3-0.5 only (0.08 and 0.6: one false alarm, 0.75: a crash lost)
EDGE_FRAC = 0.005      # a box this close to the picture's border is cut off by it, so its shape is not the vehicle's:
                       # "changed shape" does not count as crash evidence for a vehicle that was cut off within
                       # HIST_SECONDS before the contact (cars driving in at the bottom of a freeway camera). Skipping
                       # such vehicles altogether was tried: it lost test_video_4 and 7, where a crash car is at the border
DET_SIDE = 640         # the detector's input size (--imgsz): the frame is shrunk so its long side is this many pixels
DRAW_HOLD_S = 0.5      # AI view only: a box the tracker missed for a moment stays drawn this long (no blinking labels)
MIN_DET_PX = 18       # a vehicle smaller than this IN THAT shrunken picture cannot be judged: the box wobbles by 2-3 px
                       # whatever its size, which for a 12 px car reads as jumping a quarter of its length per frame.
                       # Smallest vehicle in a real crash of the test clips: 27 px; distant-freeway false alarm: 12 px
NEW_CONTACT_S = 1.0    # contact is a fresh collision only within this long of the vehicles first touching
EMERGE_S = 0.3         # a vehicle first seen ALREADY touching another one (this soon after its first box) came out from
                       # behind it. While that contact lasts its box keeps growing, which reads as a sudden speed-up or
                       # turn: only a sudden STOP still counts. On 57 min of freeway / intersection cameras 8 of 9 false
                       # pair alerts started this way (0.00-0.07 s, all speed-up / turn); real crashes: 0.63 s or more,
                       # except test_video_4, where the car enters the picture beside the motorcycle and then stops on it
OLD_CONTACT_PENALTY = 0.6   # score multiplier for long-lived overlap (passing, queues, perspective) - not a new impact
VERIFY_S = 1.0         # after a suspected collision, watch this long for post-collision behavior before alerting (0 = off)
POST_SLOW_FRAC = 0.5   # post-impact speed below this fraction of pre-impact speed = abnormal slowdown / stop
RECOVER_FRAC = 0.8     # vehicles keeping >= this fraction of their speed after contact "recovered": not a crash
BOUNCE_DEG = 100.0     # moving vehicle whose direction after contact differs this much from before = knocked back/sideways
                       # (a sharp turn or swerve stays under ~75 degrees within the same ~2 s)
ORIENT_CHANGE = 0.35   # relative change of box shape (width/height) after contact: proxy for spinning / overturning
JUMP_LEN = 1.0         # a single-frame jump bigger than this many vehicle-lengths = abrupt displacement
REJECT_MUTE_S = 2.0    # after a rejected candidate, mute that pair this long to avoid repeated candidates
ALERT_CONF_MIN = 0.50  # final accident confidence needed to alert
DEGRADED_BONUS = 0.10  # pair-score threshold is raised by this (and one more hit needed) in night/blur conditions

# ---- single-vehicle crash: no second vehicle needed (pole, wall, rollover, or the other party was never detected) ----
SOLO_SPEED = 1.2       # the vehicle must have been driving at least this fast (vehicle-lengths/s)...
SOLO_DROP = 0.6        # ...lose this share of its speed within SOLO_STOP_S (ordinary braking takes longer)...
SOLO_STOP_S = 0.6
SOLO_REST = 0.5        # ...still be below this share of its old speed 1-2 s later (it did not just brake and drive on)...
SOLO_SHAPE = 0.30      # ...and its box must have changed shape (width/height) by this share: spun, tipped, crumpled, or
                       # merged with what it hit. In the test clips hard stops change shape <= 16 %, crashes 33-71 %...
SOLO_STEADY = 0.15     # ...while its shape was steady (changing less than this) in the second BEFORE the stop: a car that
                       # turns into a parking bay or a side road and stops changes shape too, but gradually, while turning

# ---- scene conditions ---------------------------------------------------------------
SHAKE_FRAC = 0.012     # camera moved more than this fraction of the frame width in a frame = shake (sustained)
LOW_LIGHT = 45         # mean brightness (0-255) below this = night / low light
CUT_CORR = 0.40        # frame-to-frame image correlation below this = scene cut (compilation edit / camera switch).
                       # measured on test_videos: cuts -0.21..0.34, normal frames (even crashes, wipers) >= 0.50

# ---- damage state + accident severity (needs a model trained with damage classes: see dataset_tools.py) ----
DAMAGE_LEVELS = {"accident": 0, "damaged_vehicle": 2, "minor_damage": 1, "moderate_damage": 2, "severe_damage": 3, "totaled": 4}
DAMAGE_WINDOW_S = 2.0   # a vehicle's damage state = a vote over its last 2 s of detections (removes the on/off flicker)
DAMAGE_MIN_VOTES = 5    # a vehicle needs at least this many detections in the window before it can be called damaged
DAMAGE_CONF_MIN = 0.60  # a "damaged" detection below this confidence counts as undamaged (cuts ghost damage)
DAMAGE_ENTER, DAMAGE_EXIT = 0.60, 0.30   # share of weighted votes needed to become damaged / to stop being damaged
IMPACT_BINS = (1.5, 2.5, 4.0)   # closing speed at impact in vehicle-lengths/s -> MINOR / MODERATE / SEVERE / CRITICAL
INCIDENT_WATCH_S = 10.0 # keep updating a flagged accident's severity this long (damage often becomes visible after impact)
SEVERITY_NAMES = {0: "NONE", 1: "MINOR", 2: "MODERATE", 3: "SEVERE", 4: "CRITICAL"}
SEV_WEIGHTS = "damage.pt"   # looks at a FLAGGED accident only (its box, for INCIDENT_WATCH_S): the damage it sees there
                            # sets the severity. It never raises an alert, so it cannot add a false alarm
SEV_MIN_LOOKS, SEV_SHARE = 3, 0.3   # damage must be seen this often, and in this share of the looks, to count

# ---- damage model as a second, tracker-independent crash signal (--damage-weights) --------------------------------
# "a vehicle that was driving is now visibly damaged and standing still". Catches what the pair logic cannot: crashes
# where the tracker loses both vehicles at impact, and single-vehicle crashes (rollover, pole, wall).
SCAN_WEIGHTS = "accm.pt"        # default --damage-weights: yolo26m trained on accident_ds/holdout_plus.yaml. With
                                # DAMAGE_CONF_MIN 0.6 it catches 31/43 labeled crashes with 0 false alarms; the older
                                # accident.pt/.engine (tuned for DAMAGE_CONF_MIN 0.5) catches 33/43 with 3 false alarms.
                                # yolo11s.engine as --weights does NOT pass the accuracy check:
                                # 12/15 crashes and 3 false alarms instead of 13/15 and 0, from boxes only ~0.2 px apart.
                                # Adding ",damage.pt" gives damage-level severity but scored worse on the test clips
                                # (one more false alarm, one crash fewer)
DMG_SCAN_CONF = 0.25    # the damage model reports boxes down to this confidence; DAMAGE_CONF_MIN decides which ones count
DMG_EVERY_S = 1 / 6     # the damage model looks this often (see scan_due): 6 looks/s whatever the frame rate. It used to
                        # be "every 5th frame": on a 15 fps camera that is 5 looks per DMG_WINDOW_S, and 3 chance hits
                        # among them passed as a crash scene (3 false alarms in 57 min of normal traffic)
DMG_PEAK_CONF, DMG_KEEP_CONF = 0.70, 0.50   # a site the model was once this sure of stays alive on looks down to the
                        # second value: it is surest at the moment of impact, less sure of the wreck standing there after.
                        # Without the peak condition: 6 false alarms in 57 min of normal traffic
DMG_KEEP_SIZE = 0.12    # ...and only for a site at least this share of the picture width: on small, far vehicles the
                        # model's weak looks are noise (3 false alarms in normal traffic, all on vehicles ~80 px wide)
DMG_SITE_IOU = 0.3      # damaged-vehicle boxes overlapping this much in consecutive scans are the same damage site
DMG_WINDOW_S = 1.5      # a site is judged over this long...
DMG_SHARE = 0.6         # ...and must be detected in at least this share of the scans in it (min DMG_MIN_SCANS scans)
DMG_MIN_SCANS = 4
DMG_GRACE_S = 1.0       # damage already visible this soon after the video/scene starts is an old wreck, not a new crash
DMG_MOVER_S = 2.0       # a vehicle must have been driving (>= MIN_SPEED) at the site at most this long before damage appears
DMG_STILL = 0.5         # the damaged box must be (nearly) at rest: drifting slower than this many vehicle-lengths/s
DMG_WAIT = True         # a site whose vehicles are still moving is judged again at the next look, not written off:
                        # cars shoved by a crash slide on for a second or two (test_video_14 at 184 s and 228 s)
DMG_GAP_S = 0.7         # a site not detected for this long and then seen again starts over (a blip is not an old wreck)
DMG_FORGET_S = 5.0      # a site with no detection for this long is dropped
DMG_BRAKE, DMG_BRAKE_S = 0.4, 4.0   # a tracked vehicle at the site must have lost this share of its speed within
                        # SOLO_STOP_S during the last DMG_BRAKE_S seconds. The model alone is not trusted: at intersections
                        # it calls two white cars side by side, a car behind a signal pole and a pickup with a ladder rack
                        # a crash scene (3 false alarms in 57 min, hardest stop there 0 %; real crashes 56-98 %).
                        # Price: a crash where the tracker loses every vehicle BEFORE it brakes is no longer flagged

# Cameras that taught us they are hard (camera_profiles.json, written by hard_negatives.py profile from the verdicts
# operators gave in the dashboard): there, an alert raised from vehicle MOTION alone (collision, single-vehicle crash,
# rollover/wreck) is held until the crash-scene model also sees a crash at that spot. CAM-010 (a market street full of
# tricycles and motorcycles weaving through each other) raised 316 false alarms in 15 hours that way, and boxes that
# overlap on screen while the vehicles pass at different depths look like contact to the motion logic. "crash scene"
# alerts come from that model already and are not held. Cameras without a profile are not affected at all.
PROFILES_FILE = "camera_profiles.json"
PROFILE_KNOBS = ("DMG_PEAK_CONF", "DMG_KEEP_CONF", "CORROB_CONF", "CORROB_LOOKS")   # what a profile may change
MOTION_KINDS = ("collision", "single-vehicle crash", "rollover or wreck")
CORROB_CONF = 0.50      # a look counts when the crash-scene model reports an accident box this sure...
CORROB_PAD = 0.5        # ...whose centre is within the alert's box grown by this share of its size (or that overlaps it)
CORROB_LOOKS = 3        # ...and at least this many such looks...
CORROB_PRE_S = 1.0      # ...from this long before the event...
CORROB_WAIT_S = 4.0     # ...until this long after it. Then the held alert is dropped (it stays in the event log).


# ===== ENGINE START (pure NumPy: how a crash is recognised) =============================
def ramp(x, lo, hi):
    return float(np.clip((x - lo) / (hi - lo), 0.0, 1.0))


class Track:
    def __init__(self, tid):
        self.id, self.pts, self.box, self.last_seen, self.cls = tid, deque(), None, 0.0, 2   # pts: (t, cx, cy, size, w/h)
        self.dyn_hist = deque() # (t, dynamics) of the last DYN_HOLD_S seconds
        self.first_seen = None  # when this vehicle was first tracked (young tracks are ignored: ghosts, shadows)
        self.conf = None        # smoothed detection confidence
        self.contact_t = -9.0   # last time this vehicle overlapped another one
        self.votes = deque()    # (t, damage_level, confidence) per detection, for the damage vote
        self.dmg = 0            # smoothed damage level of this vehicle: 0 none, 1 minor, 2 moderate, 3 severe, 4 totaled
        self.motion = deque()   # (t, speed, width/height) of the last 3 s, for the single-vehicle crash check
        self.braked = (-9.0, 0.0)   # (when, share of its speed lost within SOLO_STOP_S): its hardest stop lately
        self.edge_t = -9.0      # last time its box was cut off by the picture's border (see EDGE_FRAC)
        self.vru = False        # seen as a motorcycle / bicycle / rider at least once (unprotected road user)

    def add(self, t, box, cls=2, level=0, conf=1.0):
        self.cls = int(cls)
        if self.first_seen is None:
            self.first_seen = t
        self.conf = conf if self.conf is None else 0.8 * self.conf + 0.2 * conf
        self.votes.append((t, level, conf))
        while self.votes and t - self.votes[0][0] > DAMAGE_WINDOW_S:
            self.votes.popleft()
        x1, y1, x2, y2 = box
        w, h = max(x2 - x1, 1.0), max(y2 - y1, 1.0)
        self.pts.append((t, (x1 + x2) / 2, (y1 + y2) / 2, max(w, h), w / h))
        self.box, self.last_seen = box, t
        while self.pts and t - self.pts[0][0] > HIST_SECONDS:
            self.pts.popleft()

    def damage_level(self, now):
        """Stable damage level: confidence-weighted vote over the last DAMAGE_WINDOW_S seconds, with hysteresis
        (hard to become 'damaged', hard to stop being 'damaged'), so single-frame flicker and ghosts don't count."""
        votes = [(l, w) for t, l, w in self.votes if now - t <= DAMAGE_WINDOW_S]
        if len(votes) < DAMAGE_MIN_VOTES:
            return self.dmg
        total = sum(w for _, w in votes)
        share = sum(w for l, w in votes if l > 0) / total if total > 0 else 0.0
        if share >= DAMAGE_ENTER:
            weight = {}
            for l, w in votes:
                if l > 0:
                    weight[l] = weight.get(l, 0.0) + w
            self.dmg = max(weight, key=lambda L: (weight[L], L))
        elif share <= DAMAGE_EXIT:
            self.dmg = 0
        return self.dmg

    def _velocity(self, t_lo, t_hi, span=0.08):
        seg = [p for p in self.pts if t_lo <= p[0] <= t_hi]
        if len(seg) < 2 or seg[-1][0] - seg[0][0] < span:
            return None
        dt = seg[-1][0] - seg[0][0]
        size = max(np.mean([p[3] for p in seg]), 1.0)          # speed in vehicle-lengths/sec
        return np.array([(seg[-1][1] - seg[0][1]) / dt, (seg[-1][2] - seg[0][2]) / dt]) / size

    def dynamics_held(self, now):
        """The strongest sudden-change signal of the last DYN_HOLD_S seconds, WITH the pre-impact velocity from that
        moment (later windows get contaminated by the post-impact motion)."""
        self.dyn_hist.append((now, self.dynamics(now)))
        while self.dyn_hist and now - self.dyn_hist[0][0] > DYN_HOLD_S:
            self.dyn_hist.popleft()
        return max((h[1] for h in self.dyn_hist), key=lambda d: d[0])

    def dynamics(self, now):
        """-> (how abruptly this vehicle's motion just changed 0..1, its velocity before that, what changed)"""
        before, recent = self._velocity(now - 1.4, now - RECENT_S, DYN_SPAN_S), self._velocity(now - RECENT_S, now)
        if before is None or recent is None:
            return 0.0, None, ""
        sb, sr = float(np.linalg.norm(before)), float(np.linalg.norm(recent))
        decel = turn = 0.0
        if sb >= MIN_SPEED:
            frac = ramp((sb - sr) / sb, 0.3, DECEL_HI)
            mid = self._velocity(now - 2 * RECENT_S, now - RECENT_S)       # speed just before the reaction window
            if mid is not None:                                           # AND it must be braking harder than a car can
                rate = (float(np.linalg.norm(mid)) - sr) / RECENT_S
                decel = min(frac, ramp(rate, DECEL_RATE_LO, DECEL_RATE_HI))
            else:
                decel = frac
            if sr > 0.3:
                cosang = np.clip(np.dot(before, recent) / (sb * sr), -1, 1)
                turn = ramp(np.degrees(np.arccos(cosang)), TURN_LO, TURN_HI)
        jerk = ramp(sr - sb, JERK_LO, JERK_HI)
        score, kind = max((decel, "sudden stop"), (turn, "sudden turn"), (jerk, "sudden speed-up"))
        return score, before, (kind if score > 0 else "")


def overlap(a, b):
    """(intersection / smaller area, IoU) of two boxes."""
    iw, ih = min(a[2], b[2]) - max(a[0], b[0]), min(a[3], b[3]) - max(a[1], b[1])
    if iw <= 0 or ih <= 0:
        return 0.0, 0.0
    inter = iw * ih
    aa, ab = (a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1])
    return inter / max(min(aa, ab), 1e-6), inter / max(aa + ab - inter, 1e-6)


class AccidentEngine:
    """Crash = two reliable tracked vehicles make NEW contact + one shows a sudden change of motion + they were closing
    on each other, persisting over several frames (candidate). A candidate becomes an alert only if the vehicles then
    behave abnormally after contact (verification). Everything else is treated as ordinary traffic."""

    def __init__(self, level_of=None):
        self.level_of = level_of or {}      # class id -> damage level (1-4); classes not listed = undamaged
        self.tracks, self.hits, self.muted = {}, {}, {}
        self.alias = {}         # tracker id -> our stable id (tracker IDs change when vehicles collide/occlude)
        self.events = []        # human-readable notes, printed by main()
        self.last = []          # this frame's overlapping pairs, for the debug view
        self.contact = {}       # pair -> [first touch time, last touch time, deepest overlap]
        self.pending = []       # suspected collisions waiting for post-collision verification
        self.degraded = False   # night / blur: stricter thresholds
        self.stats = {"candidates": 0, "verified": 0, "rejected": 0, "relinks": 0, "damage": 0, "solo": 0,
                      "ids": 0}     # end-of-run summary
        self.recent = []        # (time, box, vehicle ids) of alerts already raised: one alert per incident
        self.sites, self.scans, self.scan_start = [], deque(), None     # damage model: sites, scan times, first scan
        self.movers = deque()   # (t, cx, cy, size, speed, id) of vehicles seen driving in the last few seconds
        self.rider_cls = RIDER_CLS      # None = the tracker model has no 'person' class: every box is a vehicle
        self.two_wheel = set(TWO_WHEEL_CLS)
        self.wheeled = set()    # tracker ids seen as a vehicle at least once (forgotten with the vehicle's track)
        self.dets = []          # this frame's detections without pedestrians
        self.walkers = []       # this frame's people on foot (pedestrian mode only), for drawing
        self.views = deque()    # (t, grey picture, frame width, frame height, [(vehicle id or -1, box), ...]) of the last seconds
        self.sky = deque(maxlen=25)     # per view: median grey of the top fifth (dark night sky, see NIGHT_SKY)
        self.glare = deque(maxlen=25)   # per view: (saturated blobs, saturated %), see GLARE_BLOOMS
        self.crowd = deque()            # (t, vehicles in view, two-wheelers in view) of the last 5 s, see CROWD_VEHICLES
        self.corroborate = False        # camera profile: motion alerts need the crash-scene model to agree (PROFILES_FILE)
        self.looks = deque()            # (t, [(x1, y1, x2, y2, conf), ...]) crash-scene model looks of the last seconds
        self.held = []                  # motion alerts waiting for that agreement
        self.pedestrians = False        # camera setting: also watch for vehicles hitting people on foot (PED_*)
        self.peds = {}                  # person tracker id -> Track of a person on foot (pedestrian mode only)
        self.ped_ride = {}              # person tracker id -> [looks, looks sitting on a two-wheeler]
        self.ped_contacts = []          # contacts waiting PED_JUDGE_S to be judged: dicts, see _pedestrians

    def scene_cut(self):
        """The video jumped to a different camera/clip: every track, contact and pending candidate is meaningless now."""
        for d in (self.tracks, self.hits, self.muted, self.alias, self.contact, self.movers, self.scans, self.wheeled,
                  self.views, self.sky, self.glare, self.crowd, self.looks, self.peds, self.ped_ride):
            d.clear()
        self.pending, self.sites, self.scan_start, self.recent, self.held, self.ped_contacts = [], [], None, [], [], []

    @property
    def night_sky(self):
        return len(self.sky) >= 5 and float(np.median(self.sky)) < NIGHT_SKY

    @property
    def glare_blooms(self):
        if len(self.glare) < 5:
            return False
        blooms, sat = np.median(np.array(self.glare), axis=0)
        return blooms >= GLARE_BLOOMS and sat >= GLARE_SAT_PCT

    def _picture_untrusted(self):
        """Why the single-vehicle picture checks are not trusted now, or ""."""
        return "at night" if self.night_sky else "in heavy headlight glare" if self.glare_blooms else ""

    def canon(self, tid):
        return self.alias.get(int(tid), int(tid))

    def _relink(self, box, t, present, tid):
        """A brand-new tracker id appeared. If it sits where a vehicle that was TOUCHING another one vanished a
        moment ago, treat it as the same vehicle so its motion history survives the collision."""
        cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
        size = max(box[2] - box[0], box[3] - box[1])
        best, best_d = None, 1e18
        for s in self.tracks.values():
            if s.id in present or not (0.0 < t - s.last_seen <= RELINK_S) or s.last_seen - s.contact_t > 0.2:
                continue
            if s.last_seen - s.first_seen < MIN_TRACK_AGE_S:
                continue    # a flicker has no history worth saving, and its age would carry on: test_video_6 joined a
                            # 0.3 s ghost to a truck's box, and the jump between the two read as a crash stop
            _, px, py, ps, _a = s.pts[-1]
            d = float(np.hypot(cx - px, cy - py))
            if d <= RELINK_DIST * max(size, ps) and 0.4 <= size / max(ps, 1.0) <= 2.5 and d < best_d:
                best, best_d = s, d
        if best is None:
            return tid
        self.alias[tid] = best.id
        self.stats["relinks"] += 1
        self.events.append(f"[relink] {t:6.2f}s  tracker id {tid} treated as the same vehicle as #{best.id}")
        return best.id

    def _reliable(self, tr, t):
        """Tracked long enough and detected confidently enough to take part in a crash decision."""
        return tr.first_seen is not None and t - tr.first_seen >= MIN_TRACK_AGE_S and tr.conf >= MIN_TRACK_CONF

    @property
    def crowded(self):
        if len(self.crowd) < 10:
            return False
        n = float(np.median([c[1] for c in self.crowd]))
        two = sum(c[2] for c in self.crowd) / max(1, sum(c[1] for c in self.crowd))
        return n >= CROWD_VEHICLES or (n >= CROWD_BUSY and two >= CROWD_TWO)

    def _crowd_check(self, t, alerts):
        """Drops the alerts a crowded street raises by itself (see CROWD_VEHICLES)."""
        if not alerts or not self.crowded:
            return alerts
        kept = []
        for a in alerts:
            kind = a[4].get("kind", "")
            if kind.startswith("collision") and a[0] >= CROWD_COLLISION:
                kept.append(a)
            else:
                self.events.append(f"[crowd]    {t:6.2f}s  {kind} ({a[0]:.2f}) in a crowded street (many vehicles, mostly "
                                   "two-wheelers, stopping close together): not trusted, ignored")
        return kept

    def update(self, t, dets, cond=None, view=None):
        d = np.asarray(dets) if dets is not None else np.zeros((0, 7))
        n = int(len(d))
        two = int(sum(1 for c in d[:, 6] if int(c) in TWO_WHEEL_CLS or int(c) == RIDER_CLS)) if n else 0
        self.crowd.append((t, n, two))
        while self.crowd and t - self.crowd[0][0] > 5.0:
            self.crowd.popleft()
        return self._hold(t, self._crowd_check(t, self._update(t, dets, cond, view)))

    def apply_profile(self, profile):
        """profile: one camera's entry of PROFILES_FILE (or None): 'corroborate', plus 'thresholds' for the
        crash-scene model this camera uses ('scan_weights'), set module-wide (one camera per detector process)."""
        self.corroborate = bool((profile or {}).get("corroborate"))
        self.pedestrians = self.pedestrians or bool((profile or {}).get("pedestrians"))
        for name, value in ((profile or {}).get("thresholds") or {}).items():
            if name in PROFILE_KNOBS:
                globals()[name] = type(globals()[name])(value)

    def _hold(self, t, alerts):
        """Corroboration (see CORROB_*): motion alerts of a profiled camera wait here; returns what may go out now."""
        if not self.corroborate:
            return alerts
        out = []
        for a in alerts:
            if a[4].get("kind") in MOTION_KINDS:
                self.held.append(a)
            else:
                out.append(a)
        return out + self._release(t)

    def _release(self, t):
        out, keep = [], []
        for a in self.held:
            t0, (x1, y1, x2, y2) = a[4]["t_event"], a[2]
            px, py = CORROB_PAD * (x2 - x1), CORROB_PAD * (y2 - y1)
            seen = [lt for lt, boxes in self.looks if t0 - CORROB_PRE_S <= lt <= t0 + CORROB_WAIT_S and any(
                    c >= CORROB_CONF and (x1 - px <= (b0 + b2) / 2 <= x2 + px and y1 - py <= (b1 + b3) / 2 <= y2 + py
                                          or overlap(a[2], (b0, b1, b2, b3))[0] >= 0.3) for b0, b1, b2, b3, c in boxes)]
            if len(seen) >= CORROB_LOOKS:
                a[4]["reasons"].append(f"the crash-scene model sees a crash there too ({len(seen)} looks)")
                out.append(a)
                self.events.append(f"[agreed]   {t0:6.2f}s  {a[4]['kind']}: the crash-scene model sees it too "
                                   f"({len(seen)} looks): alert")
            elif t > t0 + CORROB_WAIT_S:
                self.recent = [r for r in self.recent if not (tuple(r[1]) == tuple(a[2]) and r[2] == set(a[1]))]   # free the
                self.events.append(                                     # spot: _claim kept it for this alertf"[unconfirmed] {t0:6.2f}s  {a[4]['kind']} ({a[0]:.2f}) on a camera with many false "
                                   f"alarms: the crash-scene model did not see a crash there ({len(seen)} of "
                                   f"{CORROB_LOOKS} looks), ignored")
            else:
                keep.append(a)
        self.held = keep
        return out

    def _update(self, t, dets, cond=None, view=None):
        """dets: Nx7 array (x1,y1,x2,y2,track_id,conf,cls); cond: {"shake","low_light","blurry"} flags from SceneMonitor;
        view: small_gray(frame), or None (every frame or only now and then: without it the stranded check is off).
        Returns confirmed alerts: [(confidence, ids, union_box, impact, info), ...]."""
        cond = cond or {}
        self.degraded = bool(cond.get("low_light") or cond.get("blurry"))
        self.last = []
        dets = everything = np.asarray(dets, np.float32).reshape(-1, 7)
        self.wheeled.update(int(i) for i in dets[dets[:, 6] != self.rider_cls, 4])
        walkers = [d for d in everything if self.pedestrians and self.rider_cls is not None and int(d[6]) == self.rider_cls
                   and int(d[4]) not in self.wheeled]
        self.walkers = walkers                          # drawn on the AI view as "person" (pedestrian mode only)
        dets = self.dets = dets[[int(i) in self.wheeled for i in dets[:, 4]]]
        rows = [(float(d[0]), float(d[1]), float(d[2]), float(d[3]), int(d[4]), int(d[6]), float(d[5])) for d in dets]
        present = {self.canon(r[4]) for r in rows if r[4] in self.alias or r[4] in self.tracks}
        raw, used = {r[4] for r in rows}, set()
        for x1, y1, x2, y2, tid, cls, conf in rows:
            if tid in self.alias and (self.alias[tid] in raw or self.alias[tid] in used):
                del self.alias[tid]                     # re-linked to a vehicle that is detected separately in this very
            used.add(self.canon(tid))                   # frame: they are two vehicles, never feed one track two boxes
            if tid in self.alias or tid in self.tracks:
                cid = self.canon(tid)
            else:
                cid = self._relink((x1, y1, x2, y2), t, present, tid)
                present.add(cid)
            lvl = self.level_of.get(cls, 0)
            if lvl and conf < DAMAGE_CONF_MIN:          # weak "damaged" detection -> treat as undamaged
                lvl = 0
            tr = self.tracks.get(cid)
            if tr is None:
                tr = self.tracks[cid] = Track(cid)
                self.stats["ids"] += 1
            tr.add(t, (x1, y1, x2, y2), cls, lvl, conf)
            tr.vru |= cls == self.rider_cls or cls in self.two_wheel
            if self.views and min(x1 / self.views[-1][2], y1 / self.views[-1][3], 1 - x2 / self.views[-1][2],
                                  1 - y2 / self.views[-1][3]) < EDGE_FRAC:
                tr.edge_t = t
        boxes = [(self.canon(d[4]) if int(d[4]) in self.wheeled else -1, tuple(float(v) for v in d[:4])) for d in everything]
        if view is not None and self.view_due(t):
            self.views.append((t, view[0].astype(np.int16), view[1], view[2], boxes))
            g = cv2.resize(np.asarray(view[0], np.uint8), (160, 90), interpolation=cv2.INTER_AREA)
            self.sky.append(float(np.median(g[:18])))
            sat = (np.asarray(view[0]) >= 235).astype(np.uint8)
            n, _, st, _ = cv2.connectedComponentsWithStats(sat)
            self.glare.append((int((st[1:, 4] >= 0.004 * sat.size).sum()), 100.0 * float(sat.mean())))
            while t - self.views[0][0] > VIEW_KEEP_S:
                self.views.popleft()
        gone = [self.tracks.pop(k) for k in [k for k, v in self.tracks.items() if t - v.last_seen > 1.5]]
        self.hits = {k: v for k, v in self.hits.items() if k[0] in self.tracks and k[1] in self.tracks}
        self.alias = {k: v for k, v in self.alias.items() if v in self.tracks}
        self.contact = {k: v for k, v in self.contact.items() if t - v[1] <= 1.5}
        self.wheeled &= self.tracks.keys() | self.alias.keys()     # a vehicle that left the picture takes its ids and
        self.muted = {k: v for k, v in self.muted.items() if v > t}  # mutes along: a camera runs for months

        active = [tr for tr in self.tracks.values() if tr.last_seen == t]
        for tr in active:
            tr.damage_level(t)
        out = []
        if cond.get("shake"):                           # camera moving: apparent vehicle motion is unreliable
            self.hits.clear()
            return out
        for tr in gone:
            out += self._stranded(tr, t, boxes)
        dyn = {tr.id: tr.dynamics_held(t) for tr in active}
        while self.movers and t - self.movers[0][0] > DMG_MOVER_S + DMG_WINDOW_S + 1.0:
            self.movers.popleft()
        for tr in active:
            v = tr._velocity(t - 0.3, t) if self._reliable(tr, t) else None
            if v is None:
                continue
            speed = float(np.linalg.norm(v))
            tr.motion.append((t, speed, tr.pts[-1][4]))
            peak = max(q[1] for q in tr.motion if q[0] >= t - SOLO_STOP_S)
            if peak >= MIN_SPEED and ((peak - speed) / peak > tr.braked[1] or t - tr.braked[0] > DMG_BRAKE_S):
                tr.braked = (t, (peak - speed) / peak)
            while t - tr.motion[0][0] > 3.0:
                tr.motion.popleft()
            if speed >= MIN_SPEED:
                self.movers.append((t, tr.pts[-1][1], tr.pts[-1][2], tr.pts[-1][3], speed, tr.id))
            out += self._solo(tr, t)
        if self.pedestrians:
            out += self._pedestrians(t, walkers, active)
        thr = PAIR_THRESH + (DEGRADED_BONUS if self.degraded else 0.0)
        need = MIN_HITS + (1 if self.degraded else 0)
        for i in range(len(active)):
            for j in range(i + 1, len(active)):
                a, b = active[i], active[j]
                o_min, iou = overlap(a.box, b.box)
                key = (min(a.id, b.id), max(a.id, b.id))
                cs = self.contact.get(key)
                if iou > 0.85:                                  # same car tracked twice
                    continue
                if o_min >= OVERLAP_MIN:                        # touching now
                    a.contact_t = b.contact_t = t
                    if cs is None or t - cs[1] > 0.3:           # contact (re)starts: [first, last, deepest, emerged, judged]
                        cs = [t, t, o_min, t - max(a.first_seen, b.first_seen) < EMERGE_S, False]
                    cs[1], cs[2] = t, max(cs[2], o_min)
                    self.contact[key] = cs
                    o_eff = cs[2]                               # how deep the contact got, not how it looks as they separate
                elif cs is not None and t - cs[1] <= AFTER_CONTACT_S:
                    o_eff = cs[2]                               # just separated: judge the aftermath of that contact
                else:
                    continue
                new_contact = (t - cs[0]) <= NEW_CONTACT_S
                if self.muted.get(a.id, 0) > t or self.muted.get(b.id, 0) > t:
                    continue
                if not (self._reliable(a, t) and self._reliable(b, t)):
                    continue
                (da, va, ka), (db, vb, kb) = dyn[a.id], dyn[b.id]
                if cs[3]:       # one came out from behind the other: its box is still growing, which reads as speeding
                    da, db = da * (ka == "sudden stop"), db * (kb == "sudden stop")    # up / turning. Only a stop counts
                dyn_pair =0.7 * max(da, db) + 0.3 * min(da, db)
                if va is None or vb is None:
                    continue    # a vehicle that only just appeared has no speed yet. Calling that "speed 0" made its
                                # ordinary driving look like a hit from behind (freeway cameras: 0.0 -> 4.1 lengths/s)
                sa, sb = a.pts[-1][3], b.pts[-1][3]
                if self.views and min(sa, sb) * DET_SIDE / max(self.views[-1][2:4]) < MIN_DET_PX:
                    continue                                        # too far away to judge (see MIN_DET_PX)
                                                                    # each speed is in ITS OWN vehicle-lengths/s: a truck and
                rel = float(np.linalg.norm(va * sa - vb * sb) / np.sqrt(sa * sb))   # a car driving side by side at the
                                                                    # same pace are not closing, so compare in pixels
                closing = ramp(rel, 0.5, 1.5)                       # slow queueing traffic scores low
                score = ramp(o_eff, OVERLAP_MIN, OVERLAP_FULL) * dyn_pair * (0.3 + 0.7 * closing)
                if not new_contact:
                    score *= OLD_CONTACT_PENALTY                    # long-lived overlap: passing, queue, perspective
                score *= 0.7 + 0.3 * ramp(min(a.conf, b.conf), MIN_TRACK_CONF, 0.6)

                ubox = (min(a.box[0], b.box[0]), min(a.box[1], b.box[1]),
                        max(a.box[2], b.box[2]), max(a.box[3], b.box[3]))
                self.last.append((ubox, score, (a.id, b.id), (a.cls, b.cls), o_eff, dyn_pair, closing, new_contact))
                dq = self.hits.setdefault(key, deque())
                if score >= thr:
                    dq.append((t, score, rel))
                while dq and t - dq[0][0] > WINDOW_S:
                    dq.popleft()
                if len(dq) >= need and not any(p["key"] == key for p in self.pending):
                    impact = max(h[2] for h in dq)
                    reasons = [f"new contact ({o_eff:.0%} overlap)", f"closing speed {impact:.1f} vehicle-lengths/s"]
                    reasons += [f"#{tr.id} {k}" for tr, k, d in ((a, ka, da), (b, kb, db)) if k and d >= 0.5]
                    pre = {}
                    for tr, v in ((a, va), (b, vb)):
                        older = [p[4] for p in tr.pts if p[0] <= t - RECENT_S] or [tr.pts[-1][4]]
                        pre[tr.id] = dict(sb=float(np.linalg.norm(v)), v=v, aspect=float(np.median(older)))
                    cand = dict(key=key, t0=t, box=ubox, impact=impact, reasons=reasons, pre=pre,
                                score=float(np.mean([h[1] for h in dq])))
                    for tid in key:
                        self.muted[tid] = t + COOLDOWN_S
                    dq.clear()
                    self.stats["candidates"] += 1
                    if VERIFY_S <= 0:
                        alert = self._emit(cand, [], 0.0)
                        if alert:
                            out.append(alert)
                    else:
                        self.pending.append(cand)
        out += self._swallowed(t) + self._verify(t)
        return out

    def _pedestrians(self, t, walkers, vehicles):
        """Pedestrian mode (PED_*): tracks the people on foot, notes a moving vehicle's new contact with one, and judges
        each contact PED_JUDGE_S later. walkers: this frame's person detections (Nx7 rows) that were never a vehicle;
        vehicles: this frame's vehicle tracks. -> [alert] or []"""
        wheels = [v.box for v in vehicles if v.cls in self.two_wheel]
        for d in walkers:
            tid, box = int(d[4]), tuple(float(v) for v in d[:4])
            tr = self.peds.get(tid)
            if tr is None:
                tr = self.peds[tid] = Track(tid)
            tr.add(t, box, int(d[6]), 0, float(d[5]))
            ride = self.ped_ride.setdefault(tid, [0, 0])
            ride[0] += 1
            ride[1] += any(overlap(box, w)[0] >= 0.5 for w in wheels)
            if self.views and min(box[0] / self.views[-1][2], box[1] / self.views[-1][3], 1 - box[2] / self.views[-1][2],
                                  1 - box[3] / self.views[-1][3]) < EDGE_FRAC:
                tr.edge_t = t
        for tid in [k for k, v in self.peds.items() if t - v.last_seen > PED_JUDGE_S + 1.0]:
            if not any(c["pid"] == tid for c in self.ped_contacts):
                self.peds.pop(tid)
                self.ped_ride.pop(tid, None)
        moving = []
        for v in vehicles:
            speeds = [q[1] for q in v.motion if q[0] >= t - 0.5]
            if self._reliable(v, t) and speeds and max(speeds) >= MIN_SPEED and v.cls not in self.two_wheel | {self.rider_cls}:
                moving.append((v, max(speeds)))
        for p in self.peds.values():
            if p.last_seen != t or t - p.first_seen < MIN_TRACK_AGE_S or p.conf < MIN_TRACK_CONF:
                continue
            looks, riding = self.ped_ride.get(p.id, (0, 0))
            if riding >= PED_RIDER_SHARE * looks or self.muted.get(("ped", p.id), 0) > t:
                continue
            for v, speed in moving:
                vh = v.box[3] - v.box[1]
                if overlap(p.box, v.box)[0] < PED_OVERLAP or abs(p.box[3] - v.box[3]) > PED_FEET * vh:
                    continue
                if any(c["pid"] == p.id and c["vid"] == v.id for c in self.ped_contacts):
                    continue
                before = [q[4] for q in p.pts if q[0] < t]
                if len(before) < 3 or float(np.median(before)) > PED_UPRIGHT:
                    continue                    # not seen standing before: no fall to tell apart
                walk, vv = p._velocity(t - 0.8, t), v._velocity(t - 0.5, t)
                if vv is None:
                    continue
                self.ped_contacts.append(dict(pid=p.id, vid=v.id, t0=t, speed=speed, walk=0.0 if walk is None else
                                              float(np.linalg.norm(walk)), box=v.box, pbox=p.box, fast=0.0,
                                              vpx=vv * v.pts[-1][3]))      # the vehicle's velocity in pixels/s
        out, keep = [], []
        for c in self.ped_contacts:
            p = self.peds.get(c["pid"])
            if p is not None and p.last_seen == t and t - c["t0"] <= 1.2:      # the fastest 0.2 s after contact, noted now:
                vel = p._velocity(t - 0.2, t)                                  # the track keeps only HIST_SECONDS
                if vel is not None:
                    px, vpx = vel * p.pts[-1][3], c["vpx"]                     # both in pixels/s
                    sv = float(np.linalg.norm(vpx))
                    cos = float(np.dot(px, vpx)) / max(float(np.linalg.norm(px)) * sv, 1e-6)
                    if cos >= np.cos(np.radians(PED_THROWN_ANGLE)) and np.linalg.norm(px) <= PED_THROWN_MAX * sv:
                        c["fast"] = max(c["fast"], float(np.linalg.norm(vel)))
            if t - c["t0"] < PED_JUDGE_S:
                keep.append(c)
                continue
            alert = self._judge_pedestrian(c, t)
            if alert:
                out.append(alert)
        self.ped_contacts = keep
        return out

    def _judge_pedestrian(self, c, t):
        p, v, t0 = self.peds.get(c["pid"]), self.tracks.get(c["vid"]), c["t0"]
        if p is None:
            return None
        after = [q for q in p.pts if t0 + 0.3 < q[0] <= t0 + PED_JUDGE_S]
        down = len(after) >= 5 and sum(q[4] >= PED_DOWN for q in after) >= 0.6 * len(after) and p.edge_t < t0
        fast = c["fast"]
        thrown = fast >= PED_THROWN and fast >= PED_THROWN_X * max(c["walk"], 0.4)
        braked = v.braked if v is not None else (-9.0, 0.0)
        stop = t0 - 0.3 <= braked[0] <= t0 + 1.5 and braked[1] >= PED_STOP
        vanished = not after and p.edge_t < t0
        evidence = down + thrown + stop + 0.5 * vanished
        if not (down or thrown) or evidence < 2:
            if c["speed"] >= MIN_SPEED and (down or thrown or stop):
                self.events.append(f"[ped-no]   {t0:6.2f}s  vehicle #{c['vid']} touched person #{c['pid']}: "
                                   f"{'down' if down else 'thrown' if thrown else 'vehicle stopped'} only, not enough: ignored")
            return None
        self.muted[("ped", c["pid"])] = t + COOLDOWN_S
        box = (min(c["box"][0], c["pbox"][0]), min(c["box"][1], c["pbox"][1]), max(c["box"][2], c["pbox"][2]),
               max(c["box"][3], c["pbox"][3]))
        if not self._claim(box, (c["vid"],), t):
            return None
        reasons = [f"vehicle #{c['vid']} reached person #{c['pid']} at {c['speed']:.1f} vehicle-lengths/s"]
        reasons += (["the person went down and stayed down"] if down else []) + \
                   ([f"the person was thrown ({fast:.1f} body-lengths/s)"] if thrown else []) + \
                   ([f"the vehicle stopped hard ({braked[1]:.0%} of its speed)"] if stop else []) + \
                   (["the person was not seen again"] if vanished else [])
        self.stats["pedestrian"] = self.stats.get("pedestrian", 0) + 1
        self.events.append(f"[pedestrian] {t0:6.2f}s  " + "; ".join(reasons))
        info = dict(t_event=t0, reasons=reasons, evidence=float(evidence), degraded=self.degraded,
                    kind="collision with a pedestrian", vru=True)
        return (min(0.95, 0.5 + 0.15 * evidence) * (0.9 if self.degraded else 1.0), (c["vid"],), box, c["speed"], info)

    def _stranded(self, tr, t, boxes):
        """A vehicle that was driving is no longer detected (its track is being dropped), nothing else is detected
        there, yet the spot where it vanished still looks different from the empty road and nothing moves in it: it
        lies there in a shape the detector does not know (rolled over). A vehicle that drove on, left the picture or
        went behind a tree leaves the spot looking as it did before it came. boxes: this frame's (id, box).
        -> [alert] or []"""
        tv, box = tr.last_seen, tr.box
        if not self.views or self.degraded or self.muted.get(tr.id, 0) > t:
            return []
        _q, now, W, H, _b = self.views[-1]
        if not self._reliable(tr, tv) or tv - tr.first_seen < 1.0:
            return []
        if box[0] < 0.02 * W or box[1] < 0.02 * H or box[2] > 0.98 * W or box[3] > 0.98 * H:
            return []                                   # it drove out of the picture
        if (box[2] - box[0]) * (box[3] - box[1]) < STRAND_AREA * W * H:
            return []
        v, v_end = tr._velocity(tv - HIST_SECONDS, tv), tr._velocity(tv - 0.5, tv)
        if v is None or v_end is None or min(np.linalg.norm(v), np.linalg.norm(v_end)) < STRAND_SPEED:
            return []                                   # parked, waiting or just stopped: its box only flickered off
        if any(overlap(box, b)[0] >= 0.3 for _i, b in boxes):
            return []                                   # re-numbered by the tracker, or hidden behind another vehicle
        views = list(self.views)
        here = [i for i, w in enumerate(views) if any(i_ == tr.id and overlap(box, b)[0] >= 0.02 for i_, b in w[4])]
        empty = [w[1] for w in views[:here[0]] if all(overlap(box, b)[0] < 0.02 for _i, b in w[4])][-9:] if here else []
        ago = next((w[1] for w in reversed(views) if views[-1][0] - w[0] >= 0.4), None)
        hit = bool(here) and len(empty) < 3 and tv - tr.contact_t <= STRAND_HIT_S and             min(np.linalg.norm(v), np.linalg.norm(v_end)) >= MIN_SPEED
        if hit:                                         # something stood there all along and it drove into it: compare
            empty = [w[1] for w in views[:here[0]]][-9:]    # with the spot as it was before it came (see STRAND_HIT_S)
        if len(empty) < 3 or ago is None:               # no pictures of the empty road (it stood there all along)
            return []
        gh, gw = now.shape
        y0, y1, x0, x1 = int(box[1] * gh / H), int(np.ceil(box[3] * gh / H)), int(box[0] * gw / W), int(np.ceil(box[2] * gw / W))
        py, px = max(2, (y1 - y0) // 2), max(2, (x1 - x0) // 2)
        spot, wide = np.s_[y0:y1, x0:x1], np.s_[max(0, y0 - py):y1 + py, max(0, x0 - px):x1 + px]
        road = np.zeros_like(now, np.float32)           # the median of several pictures: a car that happened to pass
        road[wide] = np.median([e[wide] for e in empty], axis=0)    # through undetected does not count as "the road"
        around = np.ones(now.shape, bool)
        around[spot] = False
        light = float(np.median((now - road)[wide][around[wide]]))   # headlights / clouds change the whole area alike
        diff = float((np.abs(now[spot] - road[spot] - light) > STRAND_GRAY).mean())
        moving = float((np.abs(now[spot] - ago[spot]) > STRAND_GRAY).mean())
        speed = float(np.linalg.norm(v))
        if hit:
            # same picture guards as the plain stranded case below: glare, night or a crowd changes the spot too
            if diff < STRAND_HIT_DIFF or self._picture_untrusted() or self.crowded or not self._claim(box, (tr.id,), t):
                return []
            reasons = [f"#{tr.id} vanished while touching a standing vehicle", f"no vehicle is recognised there any more, but "
                       f"{diff:.0%} of the spot looks different from before it came",
                       f"it was driving at {speed:.1f} vehicle-lengths/s just before"]
            self.stats["solo"] += 1
            self.events.append(f"[stranded] {tv:6.2f}s  " + "; ".join(reasons))
            return [(min(1.0, 0.2 + diff), (tr.id,), box, speed, dict(t_event=tv, reasons=reasons, evidence=1.0, degraded=False,
                                                                      kind="collision", vru=tr.vru))]
        if now[spot].std() < STRAND_TEXTURE * max(float(road[spot].std()), 1.0):
            return []                                   # the spot is as plain as the road was (or plainer): nothing lies there
        if diff < STRAND_DIFF or moving > STRAND_STILL:
            return []
        if self._picture_untrusted():
            self.events.append(f"[stranded] {tv:6.2f}s  #{tr.id} vanished and its spot changed, but {self._picture_untrusted()} "
                               "headlights and glare change the road too: ignored")
            return []
        if not self._claim(box, (tr.id,), t):
            return []
        reasons = [f"#{tr.id} is no longer recognised as a vehicle, but something still lies where it vanished "
                   f"({diff:.0%} of the spot differs from the empty road)", "nothing there is moving",
                   f"it was driving at {speed:.1f} vehicle-lengths/s just before"]
        self.stats["solo"] += 1
        self.events.append(f"[stranded] {tv:6.2f}s  " + "; ".join(reasons))
        return [(min(1.0, 0.45 + diff), (tr.id,), box, speed, dict(t_event=tv, reasons=reasons, evidence=1.0, degraded=False,
                                                                   kind="rollover or wreck", vru=tr.vru))]

    def _swallowed(self, t):
        """A moving vehicle vanished the moment it touched another one and has not been seen since, and that other
        vehicle's box has been bigger ever since. The pair check cannot score this: there are no frames with both.
        A vehicle that is only hidden behind another one does not make that one's box grow. -> [alert] or []"""
        out = []
        for key, cs in self.contact.items():
            for v, s in (key, key[::-1]):
                V, S = self.tracks.get(v), self.tracks.get(s)
                if cs[4] or V is None or S is None or S.last_seen != t or t - V.last_seen < SWALLOW_S:
                    continue
                tv = V.last_seen
                if tv - cs[1] > 0.05 or tv - cs[0] > NEW_CONTACT_S:    # it was not touching when it vanished / old contact
                    continue
                cs[4] = True
                if self.degraded or max(self.muted.get(v, 0), self.muted.get(s, 0)) > t or cs[3]:
                    continue
                if not (self._reliable(V, tv) and self._reliable(S, t)):
                    continue
                vv, vs = V._velocity(tv - 0.3, tv), S._velocity(tv - 0.3, tv)
                if vv is None or vs is None or np.linalg.norm(vv) < MIN_SPEED:
                    continue
                rel = float(np.linalg.norm(vv - vs))
                area = [(p[0], p[3] * p[3] / max(p[4], 1 / p[4])) for p in S.pts]
                pre, post = [a for q, a in area if q <= cs[0]], [a for q, a in area if q > tv]
                if rel < SWALLOW_CLOSING or len(pre) < 3 or len(post) < 3:
                    continue
                grow, third = float(np.median(post) / np.median(pre)), max(1, len(pre) // 3)
                trend = float(np.median(pre[-third:]) / np.median(pre[:third]))    # its size BEFORE the contact
                if not SWALLOW_GROW <= grow <= SWALLOW_MAX or abs(trend - 1.0) > SWALLOW_STEADY:
                    continue
                ubox = (min(V.box[0], S.box[0]), min(V.box[1], S.box[1]), max(V.box[2], S.box[2]), max(V.box[3], S.box[3]))
                why = [f"#{v} vanished at contact and was not seen again",
                       f"#{s}'s outline is {grow:.0%} of its size before (it was steady until then: {trend:.0%})"]
                cand = dict(key=key, t0=tv, box=ubox, impact=rel, score=0.7 + 0.3 * ramp(min(V.conf, S.conf), MIN_TRACK_CONF, 0.6),
                            reasons=[f"new contact ({cs[2]:.0%} overlap)", f"closing speed {rel:.1f} vehicle-lengths/s"])
                for tid in key:
                    self.muted[tid] = t + COOLDOWN_S
                self.stats["candidates"] += 1
                alert = self._emit(cand, why, 1.4)
                if alert:
                    self.stats["verified"] += 1
                    self.events.append(f"[verified] {tv:6.2f}s  vehicles {key}: " + "; ".join(why))
                    out.append(alert)
        return out

    def _solo(self, tr, t):
        """Single-vehicle crash check, looking back 2 s: was this vehicle driving, did it stop far harder than
        braking, has it stayed there, and did its box change shape while doing so? -> [alert] or []"""
        h = tr.motion
        i = next((k for k, q in enumerate(h) if q[0] >= t - 2.0), None)
        if i is None or h[i][0] > t - 1.9 or h[i][1] < SOLO_SPEED or self.muted.get(("solo", tr.id), 0) > t:
            return []
        t0, v0 = h[i][0], h[i][1]
        if tr.contact_t >= t0:
            return []       # another vehicle's box touched it meanwhile: that one hides part of it, which changes its
                            # shape and shifts its centre (stop-and-go traffic, queues). Not a SINGLE-vehicle event
        drive = [q[1] for q in h if t0 - 1.0 <= q[0] < t0]
        if len(drive) < 3 or np.median(drive) < 0.5 * SOLO_SPEED:
            return []       # it was not driving before: its box jumped once (tracker swapped two queueing cars). Median
                            # speed in the second before: 0.02 and 0.10 in such jumps, 1.03 in test_video_9's pole crash
        stop = [q[1] for q in h if t0 < q[0] <= t0 + SOLO_STOP_S]
        rest = [q[1] for q in h if q[0] > t0 + 1.0]
        after = [q[2] for q in h if t0 + 0.3 < q[0] <= t0 + 1.3]
        if len(stop) < 4 or len(rest) < 3 or len(after) < 3 or min(stop) > (1 - SOLO_DROP) * v0 or max(rest) > SOLO_REST * v0:
            return []
        before = [q[2] for k, q in enumerate(h) if i - 8 <= k <= i]
        older = [q[2] for q in h if t0 - 0.9 <= q[0] <= t0 - 0.45]
        shape = abs(float(np.median(after)) / max(float(np.median(before)), 1e-6) - 1.0)
        if shape < SOLO_SHAPE + (0.1 if self.degraded else 0.0) or len(older) < 3:
            return []
        if abs(float(np.median(older)) / max(float(np.median(before)), 1e-6) - 1.0) > SOLO_STEADY:
            return []                                   # its shape was already changing: a turn (or entering the picture)
        self.muted[("solo", tr.id)] = t + COOLDOWN_S
        if not self._claim(tr.box, (tr.id,), t):
            return []
        self.stats["solo"] += 1
        reasons = [f"#{tr.id} stopped far harder than braking ({v0:.1f} -> {min(stop):.1f} vehicle-lengths/s within {SOLO_STOP_S} s)",
                   "and stayed there", f"its outline changed shape by {shape:.0%} (spun, tipped, crumpled or merged with what it hit)"]
        self.events.append(f"[solo]     {t0:6.2f}s  " + "; ".join(reasons))
        info = dict(t_event=t0 + 0.3, reasons=reasons, evidence=1.0, degraded=self.degraded,
                    kind="single-vehicle crash", vru=tr.vru)
        return [(min(1.0, 0.45 + shape) * (0.9 if self.degraded else 1.0), (tr.id,), tr.box, v0, info)]

    def _claim(self, box, ids, t):
        """One alert per incident: False if an alert within COOLDOWN_S was already raised in this area, for one of
        these vehicles (ids alone are not enough - a crash often re-numbers the vehicles), or next to where one of
        that alert's vehicles stands NOW: wrecks roll on, doors open, people get out and traffic squeezes past
        (test_video_11: a car passing behind the stopped wreck 12 s later looked like a second crash)."""
        self.recent = [r for r in self.recent if t - r[0] <= COOLDOWN_S]
        if any(overlap(box, rb)[0] >= 0.3 or set(ids) & rids
               or any(i in self.tracks and overlap(box, self.tracks[i].box)[0] >= 0.3 for i in rids)
               for _rt, rb, rids in self.recent):
            return False
        self.recent.append((t, box, set(ids)))
        return True

    def view_due(self, t):
        """True when update() will keep a picture of this frame (one per VIEW_EVERY_S): only then is small_gray needed."""
        return not self.views or t - self.views[-1][0] >= 0.9 * VIEW_EVERY_S

    def idle(self, t):
        """True when no vehicle id is in use any more: none tracked, being verified, muted, part of a recent alert or
        in the kept pictures (so ~VIEW_KEEP_S after the last vehicle left, COOLDOWN_S after an alert). The tracker
        can then restart its numbering at #1 (see main) without two vehicles ever sharing an id."""
        self.recent = [r for r in self.recent if t - r[0] <= COOLDOWN_S]
        return not (self.tracks or self.pending or self.muted or self.recent or self.movers
                    or any(i >= 0 for w in self.views for i, _b in w[4]))

    def debris(self, box, t_event):
        """How much new, motionless stuff lies on the road around an accident (broken parts, fluid, a shed load)?
        Compares the latest small picture with the ones from before t_event, around box, outside every vehicle box of
        then and now. -> number of changed picture points (of the 320x180 view), or None when it cannot tell."""
        views = list(self.views)
        before = [w for w in views if w[0] <= t_event - 0.4][-5:]
        if len(before) < 3 or views[-2][0] <= before[-1][0]:
            return None
        _t, now, W, H, _b = views[-1]
        gh, gw = now.shape
        sx, sy = gw / W, gh / H
        px, py = 0.5 * (box[2] - box[0]), 0.5 * (box[3] - box[1])
        look = np.zeros(now.shape, bool)
        look[max(0, int((box[1] - py) * sy)):int((box[3] + py) * sy) + 1, max(0, int((box[0] - px) * sx)):int((box[2] + px) * sx) + 1] = True
        for w in before + views[-2:]:
            for _i, (x1, y1, x2, y2) in w[4]:
                mx, my = DEBRIS_PAD * (x2 - x1), DEBRIS_PAD * (y2 - y1)
                look[max(0, int((y1 - my) * sy)):int((y2 + my) * sy) + 1, max(0, int((x1 - mx) * sx)):int((x2 + mx) * sx) + 1] = False
        road = np.median([w[1] for w in before], axis=0)
        return int((look & (np.abs(now - road) > DEBRIS_DIFF) & (np.abs(now - views[-2][1]) < DEBRIS_DIFF / 2)).sum())

    def scan_due(self, t):
        """True once per DMG_EVERY_S: time to give damage_scan() the trained model's boxes for this frame."""
        due = t >= getattr(self, "_next_scan", t)
        if due:
            self._next_scan = t + DMG_EVERY_S - 1e-3
        return due

    def damage_scan(self, t, boxes):
        self.looks.append((t, [tuple(float(v) for v in b[:5]) for b in boxes]))
        while self.looks and t - self.looks[0][0] > CORROB_PRE_S + CORROB_WAIT_S + 2.0:
            self.looks.popleft()
        return self._crowd_check(t, self._damage_scan(t, boxes)) + (self._release(t) if self.held else [])

    def _damage_scan(self, t, boxes):
        """boxes: [(x1, y1, x2, y2, conf, level 1-4), ...] = damaged vehicles the damage model sees in this frame.
        Returns alerts in the same form as update(). An alert needs ALL of: the damage was not there when watching
        began, it is detected again and again at the same spot, the spot is at rest, and a vehicle was driving there
        just before. So old wrecks, one-frame glitches, healthy cars driving by and parked cars stay quiet."""
        if self.scan_start is None:
            self.scan_start = t
        self.scans.append(t)
        while t - self.scans[0] > DMG_WINDOW_S:
            self.scans.popleft()
        for x1, y1, x2, y2, conf, level in boxes:
            if conf < DMG_KEEP_CONF:
                continue
            box = (float(x1), float(y1), float(x2), float(y2))
            site = max(self.sites, key=lambda s: overlap(box, s["box"])[1], default=None)
            if site is None or overlap(box, site["box"])[1] < DMG_SITE_IOU:
                if conf < DAMAGE_CONF_MIN:              # a weak look never opens a site, it only keeps one going
                    continue
                site = dict(first=t, last=t, hits=deque(), done=False, level=0, peak=0.0)
                self.sites.append(site)
            elif conf < DAMAGE_CONF_MIN and (site["peak"] < DMG_PEAK_CONF or not self.views or
                                             max(x2 - x1, y2 - y1) < DMG_KEEP_SIZE * self.views[-1][2]):
                continue
            if t - site["last"] > DMG_GAP_S and not site["done"]:
                site["first"] = t                       # seen again after a gap: the earlier sighting was a one-off blip
            site["box"], site["last"], site["peak"] = box, t, max(site["peak"], float(conf))
            site["hits"].append((t, (box[0] + box[2]) / 2, (box[1] + box[3]) / 2,
                                 max(box[2] - box[0], box[3] - box[1], 1.0), float(conf), int(level)))
        out = []
        self.sites = [s for s in self.sites if t - s["last"] <= DMG_FORGET_S]
        for s in self.sites:
            h = s["hits"]
            while h and t - h[0][0] > DMG_WINDOW_S:
                h.popleft()
            if not h:
                continue
            votes = {}
            for q in h:
                votes[q[5]] = votes.get(q[5], 0.0) + q[4]
            s["level"] = max(votes, key=lambda L: (votes[L], L))
            if s["done"] or len(self.scans) < DMG_MIN_SCANS or len(h) < DMG_SHARE * len(self.scans):
                continue
            drift = np.hypot(h[-1][1] - h[0][1], h[-1][2] - h[0][2]) / h[-1][3] / max(h[-1][0] - h[0][0], 1e-6)
            cx, cy, t_rest = h[-1][1], h[-1][2], h[0][0] + 0.3
            passing = {m[5] for m in self.movers if m[0] > t_rest}        # still driving now: not the damaged vehicle
            came = [m for m in self.movers if s["first"] - DMG_MOVER_S <= m[0] <= t_rest
                    and np.hypot(m[1] - cx, m[2] - cy) <= max(m[3], h[-1][3]) * (1.0 + m[4] * max(s["first"] - m[0], 0.0))]
            reach = [m for m in came if m[5] not in passing]
            if drift > DMG_STILL or (DMG_WAIT and came and not reach):
                continue                                # ...or the vehicles that drove there are still rolling: look again
            s["done"] = True                            # judged once, at the moment it is seen at rest
            if not reach or s["first"] - self.scan_start < DMG_GRACE_S:    # there, steadily, since watching began
                continue
            conf = float(np.mean([q[4] for q in h])) * (0.9 if self.degraded else 1.0)
            ids = tuple(tr.id for tr in self.tracks.values() if tr.last_seen >= t - 0.2 and overlap(tr.box, s["box"])[0] >= 0.5)
            if conf < ALERT_CONF_MIN:
                continue
            at = [tr for tr in self.tracks.values() if overlap(tr.box, s["box"])[0] >= 0.3]
            if max((tr.braked[1] for tr in at if t - tr.braked[0] <= DMG_BRAKE_S), default=0.0) < DMG_BRAKE:
                if DMG_WAIT and any(tr.motion and t - tr.motion[-1][0] <= 0.3 and tr.motion[-1][1] >= 0.5 * MIN_SPEED for tr in at):
                    s["done"] = False                   # still sliding: its hard stop may be about to come, look again
                    continue
                self.events.append(f"[damage]   {s['first']:6.2f}s  looks like a crash scene to the trained model, but no "
                                   "vehicle there stopped hard: ignored")
                continue
            if self._picture_untrusted():
                self.events.append(f"[damage]   {s['first']:6.2f}s  looks like a crash scene to the trained model, but "
                                   f"{self._picture_untrusted()} it is not trusted (it learned from daylight photos): ignored")
                continue
            if any(t - r[0] <= COOLDOWN_S for r in self.recent):    # crashed vehicles roll on and stop elsewhere: damage
                self.events.append(f"[damage]   {s['first']:6.2f}s  damaged vehicle at rest: part of the accident "
                                   "already reported (severity updated)")     # seen soon after an alert is that accident
                continue
            self._claim(s["box"], ids, t)
            speed = max(m[4] for m in reach)
            self.stats["damage"] += 1
            info = dict(t_event=s["first"], evidence=1.0, degraded=self.degraded, kind="crash scene",
                        vru=any(self.tracks[i].vru for i in ids),
                        reasons=[(f"vehicle visibly damaged ({SEVERITY_NAMES[s['level']].lower()}, " if s["level"] else "crash scene recognised (")
                                 + f"{len(h)} of {len(self.scans)} looks by the trained model)",
                                 f"it was driving at {speed:.1f} vehicle-lengths/s just before", "now at rest"])
            self.events.append(f"[damage]   {s['first']:6.2f}s  " + "; ".join(info["reasons"]))
            out.append((conf, ids, s["box"], speed, info))
        return out

    def _emit(self, cand, extra_reasons, evidence):
        factor = (0.9 if self.degraded else 1.0) * (0.85 + 0.15 * min(1.0, evidence / 2.0))
        conf = min(1.0, cand["score"] * factor)
        if conf >= ALERT_CONF_MIN and not self._claim(cand["box"], cand["key"], cand["t0"]):
            self.events.append(f"[merged]   {cand['t0']:6.2f}s  vehicles {cand['key']}: same area as an accident already reported")
            return None
        if conf < ALERT_CONF_MIN:
            self.stats["rejected"] += 1
            self.events.append(f"[rejected] {cand['t0']:6.2f}s  vehicles {cand['key']}: confidence {conf:.2f} below {ALERT_CONF_MIN}")
            return None
        info = dict(t_event=cand["t0"], reasons=cand["reasons"] + extra_reasons, evidence=evidence, degraded=self.degraded,
                    kind="collision", vru=any(self.tracks[i].vru for i in cand["key"] if i in self.tracks))
        return (conf, cand["key"], cand["box"], cand["impact"], info)

    def _verify(self, t):
        """Post-collision check: do the vehicles behave abnormally AFTER contact? Passing, turning, braking and
        other ordinary traffic carries on normally and is rejected here."""
        out, keep = [], []
        for p in self.pending:
            if t - p["t0"] < VERIFY_S:
                keep.append(p)
                continue
            ev, why, recovered = 0.0, [], []
            for tid, pre in p["pre"].items():
                tr = self.tracks.get(tid)
                if tr is None or t - tr.last_seen > 0.5:
                    ev += 0.4
                    why.append(f"#{tid} lost right after contact")
                    continue
                post = tr._velocity(t - 0.5, t)
                sp = float(np.linalg.norm(post)) if post is not None else None
                if sp is not None:
                    if sp - pre["sb"] >= JERK_LO:
                        ev += 1.0
                        why.append(f"#{tid} suddenly pushed ({pre['sb']:.1f} -> {sp:.1f} vehicle-lengths/s)")
                    elif pre["sb"] >= MIN_SPEED:
                        bounce = 0.0
                        if sp >= 0.5 * MIN_SPEED:
                            bounce = np.degrees(np.arccos(np.clip(np.dot(post, pre["v"]) / (sp * pre["sb"]), -1, 1)))
                        if sp <= POST_SLOW_FRAC * pre["sb"]:
                            ev += 1.0
                            why.append(f"#{tid} slowed to {sp / pre['sb']:.0%} of its pre-impact speed")
                        elif bounce >= BOUNCE_DEG:
                            ev += 1.0
                            why.append(f"#{tid} knocked off course ({bounce:.0f} degree change of direction)")
                        elif sp >= RECOVER_FRAC * pre["sb"]:
                            recovered.append(tid)
                seg = [q for q in tr.pts if q[0] >= p["t0"]]
                if len(seg) >= 3:
                    shape = float(np.median([q[4] for q in seg]))
                    if abs(shape / max(pre["aspect"], 1e-6) - 1.0) >= ORIENT_CHANGE and tr.edge_t < p["t0"] - HIST_SECONDS:
                        ev += 1.0
                        why.append(f"#{tid} changed orientation/shape")
                    steps = [np.hypot(seg[k + 1][1] - seg[k][1], seg[k + 1][2] - seg[k][2]) / max(seg[k][3], 1.0)
                             for k in range(len(seg) - 1) if seg[k + 1][0] - seg[k][0] <= 0.2]
                    if steps and max(steps) > JUMP_LEN:
                        ev += 0.4
                        why.append(f"#{tid} abrupt displacement")
            if ev >= 1.0:
                alert = self._emit(p, why, ev)
                if alert:
                    self.stats["verified"] += 1
                    out.append(alert)
                    self.events.append(f"[verified] {p['t0']:6.2f}s  vehicles {p['key']}: " + "; ".join(why))
                    continue
            else:
                note = "vehicles resumed normal speed" if recovered else "no abnormal behavior after contact"
                self.stats["rejected"] += 1
                self.events.append(f"[rejected] {p['t0']:6.2f}s  vehicles {p['key']}: {note}")
            for tid in p["key"]:
                self.muted[tid] = t + REJECT_MUTE_S
        self.pending = keep
        return out

    def severity(self, incident, t):
        """Severity of a flagged accident -> (level 0-4, damage_level, impact_level, vehicles_involved).
        level = the visible damage; while none is visible, the impact strength (a light hit that leaves a damaged
        vehicle is MINOR, a fast one that leaves no visible damage keeps its estimate from speed); +1 if three or
        more vehicles are involved. incident["dmg"]: damage level SEV_WEIGHTS has seen in the incident's box.
        These bands are heuristics, NOT validated against real crash outcomes."""
        involved = [tr for tr in self.tracks.values()
                    if tr.id in incident["ids"] or (tr.last_seen == t and overlap(tr.box, incident["box"])[0] >= 0.5)]
        dmg = max([tr.dmg for tr in involved] + [s["level"] for s in self.sites
                                                 if s["hits"] and overlap(s["box"], incident["box"])[0] >= 0.3]
                  + [incident.get("dmg", 0)])
        imp = 1 + sum(incident["impact"] >= b for b in IMPACT_BINS)
        level = imp if imp == 1 else dmg or imp     # a light hit stays MINOR however bad the damage looks
        if len(involved) >= 3:
            level = min(4, level + 1)
        return level, dmg, imp, len(involved)


MEDICAL = {1: "IMMEDIATE", 2: "URGENT", 3: "CHECK"}


def triage(kind, vru, level):
    """Medical dispatch priority of an alert -> (1 IMMEDIATE / 2 URGENT / 3 CHECK, why). kind + vru come from the
    alert's info, level from severity(). It is judged from HOW the crash happened only: a camera cannot see injuries,
    so it leans towards sending help. A heuristic, NOT validated against real outcomes and not a medical assessment."""
    if kind == "collision with a pedestrian":
        return 1, "pedestrian struck by a vehicle (unprotected)"
    if vru:
        return 1, "motorcycle or bicycle rider involved (unprotected)"
    if kind == "rollover or wreck":
        return 1, "vehicle overturned or wrecked (occupants may be trapped)"
    if level >= 3:
        return 1, "high-speed impact or heavy damage"
    if level == 2:
        return 2, "moderate impact or damage, injuries likely"
    return 3, "light impact or minor damage, probably damage only: confirm on camera"
# ===== ENGINE END =========================================================================


# ===== SCENE MONITOR START (image quality + camera stability) =============================
class SceneMonitor:
    """Per-frame checks for the conditions that fool video AI: low light, blur/fog/rain, and camera shake.
    Blur is judged against this camera's own recent normal, so it needs no absolute threshold."""

    def __init__(self):
        self.prev, self.win, self.base_sharp, self.n = None, None, None, 0
        self.shakes, self.light, self.sharp = deque(maxlen=8), deque(maxlen=25), deque(maxlen=25)

    def update(self, frame):
        g = cv2.cvtColor(cv2.resize(frame, (160, 90), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        gf = g.astype(np.float32)
        sharp = float(cv2.Laplacian(g, cv2.CV_32F).var())
        self.light.append(float(gf.mean()))
        self.sharp.append(sharp)
        self.base_sharp = sharp if self.base_sharp is None else 0.9995 * self.base_sharp + 0.0005 * sharp
        self.n += 1
        shaking = cut = False
        if self.prev is not None:
            if self.win is None:
                self.win = cv2.createHanningWindow((160, 90), cv2.CV_32F)
            (dx, dy), _ = cv2.phaseCorrelate(self.prev.copy(), gf.copy(), self.win)   # copies: OpenCV 5 windows its inputs in place
            a = np.roll(self.prev, (int(round(dy)), int(round(dx))), axis=(0, 1))     # undo the shift: shake is not a cut
            a, b = a - a.mean(), gf - gf.mean()
            cut = float((a * b).sum() / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-6)) < CUT_CORR
            shaking = not cut and float(np.hypot(dx, dy)) / 160.0 > SHAKE_FRAC
        self.prev = gf
        if cut:                                         # new view: forget the old camera's light/sharpness/shake history
            self.shakes.clear()
            self.light.clear()
            self.sharp.clear()
            self.light.append(float(gf.mean()))
            self.sharp.append(sharp)
            self.base_sharp, self.n = sharp, 1
        self.shakes.append(shaking)
        return dict(cut=cut, shake=sum(self.shakes) >= 5,
                    low_light=float(np.mean(self.light)) < LOW_LIGHT,
                    blurry=self.n >= 200 and float(np.median(self.sharp)) < 0.5 * self.base_sharp)
# ===== SCENE MONITOR END ==================================================================


# ===== SOUND (extra evidence for an alert, never a reason to drop one) ======================
SOUND_SR, SOUND_WIN = 16000, 0.05   # the sound track is judged as loudness per 0.05 s
SOUND_BANG_DB = 12.0    # louder than the 3 s before by this much = a bang. Of the 14 crash clips only ONE has an audible
                        # impact (test_video_12: +25.6 dB); the others are silent, dubbed or filmed from too far away
                        # (-0.9..+6.4 dB at the crash), and no normal-traffic clip has sound. So silence proves nothing:
                        # a bang adds confidence, its absence changes nothing
SOUND_BONUS = 0.10      # confidence added to an alert that comes with a bang
DEBRIS_DIFF, DEBRIS_PAD = 25, 0.15  # grey levels a road point must have changed by; margin kept around each vehicle box
DEBRIS_MIN = 40         # this many changed points around the accident = debris on the road
DEBRIS_WAIT_S = 3.0     # debris is looked for at the alert and this long after it (snapshot + log keep the first value)
DEBRIS_BONUS = 0.10     # confidence added, like sound: debris is evidence for an alert and never needed for one


class SoundMonitor:
    """Listens to the source's sound track through ffmpeg, in a thread of its own. A stream gets a second connection
    for this (--no-sound turns it off). No sound track, or no ffmpeg: bang() answers None."""

    def __init__(self, source, live):
        self.live, self.db = live, deque(maxlen=int(120 / SOUND_WIN) if live else None)    # (time, dB)
        cmd = ["ffmpeg", "-v", "error"] + (["-rtsp_transport", "tcp"] if str(source).lower().startswith("rtsp") else [])
        self.proc = subprocess.Popen(cmd + ["-i", str(source), "-vn", "-ac", "1", "-ar", str(SOUND_SR), "-f", "s16le", "-"],
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        n, k = int(SOUND_SR * SOUND_WIN) * 2, 0         # bytes per window (16 bit)
        while len(raw := self.proc.stdout.read(n)) == n:
            x = np.frombuffer(raw, np.int16).astype(np.float32) / 32768
            self.db.append((time.time() if self.live else k * SOUND_WIN, 20 * float(np.log10(np.sqrt((x * x).mean()) + 1e-6))))
            if k == 0:
                log("sound track found: an impact sound adds confidence to an alert")
            k += 1

    def bang(self, t):
        """The biggest jump in loudness (dB above the median of the 3 s before it) from 1 s before to 2 s after t,
        or None if there is no sound from then."""
        h, best = list(self.db), None
        for k, (q, v) in enumerate(h):
            past = [w[1] for w in h[max(0, k - 64):max(0, k - 4)]]
            if t - 1.0 <= q <= t + 2.0 and len(past) >= 20:
                best = max(v - float(np.median(past)), -99.0 if best is None else best)
        return best


class LiveReader:
    """The newest frame of a live stream (RTSP/HTTP), read by cv2 + FFmpeg over TCP in a thread of its own.
    ultralytics' own stream loader stalled for 40+ s on the gateway's feed ("Waiting for stream 0"); this starts at
    once, and when the detector is slower than the camera it skips to the newest frame instead of lagging behind.
    A lost stream is reopened every 2 s (the watchdog in main() exits if nothing comes for STALL_EXIT_S)."""

    def __init__(self, source):
        os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", "rtsp_transport;tcp")
        self.source, self.frame, self.seq = source, None, 0
        self.cond = threading.Condition()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        while True:
            cap = cv2.VideoCapture(self.source, cv2.CAP_FFMPEG)
            while cap.isOpened():
                ok, frame = cap.read()
                if not ok:
                    break
                with self.cond:
                    self.frame, self.seq = frame, self.seq + 1
                    self.cond.notify_all()
            cap.release()
            log("camera stream lost: reconnecting")
            time.sleep(2)

    def frames(self):
        seen = 0
        while True:
            with self.cond:
                self.cond.wait_for(lambda: self.seq != seen)
                frame, seen = self.frame, self.seq
            yield frame


class LivePublisher:
    """Sends the AI's view (the drawn frames: boxes, labels, banner) to an RTSP server as a live stream, for the
    dashboard's live "AI vision" switch. H.264 on the GPU (NVENC) when ffmpeg has it, else x264; an IDR frame every
    20 frames (about a second at camera rates) keeps the delay short and lets a viewer start at once. Frames pass through a 2-frame queue to a thread of their own: a slow network
    drops AI frames, never slows the detector. ffmpeg is restarted if it stops (server restarted, network blip)."""

    def __init__(self, url):
        self.url, self.proc, self.size = url, None, None
        self.frames = queue.Queue(maxsize=2)
        encoders = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True).stdout
        self.codec = (["-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ll", "-rc", "cbr", "-b:v", "2M", "-forced-idr", "1"] if "h264_nvenc" in encoders
                      else ["-c:v", "h264_videotoolbox", "-realtime", "1", "-b:v", "2M"] if "h264_videotoolbox" in encoders   # a Mac
                      else ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-b:v", "2M"])
        threading.Thread(target=self._send, daemon=True).start()
        log(f"publishing the AI view live to {url} ({self.codec[1]})")

    def add(self, frame):
        try:
            self.frames.put_nowait(frame)
        except queue.Full:
            pass

    def _start(self, w, h):
        cmd = ["ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-use_wallclock_as_timestamps", "1",
               "-i", "-", *self.codec, "-pix_fmt", "yuv420p", "-bf", "0", "-g", "20",
               "-fps_mode", "passthrough", "-f", "rtsp", "-rtsp_transport", "tcp", self.url]
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.size = (w, h)

    def _send(self):
        while True:
            frame = self.frames.get()
            if frame is None:
                break
            h, w = frame.shape[:2]
            if w > CLIP_WIDTH:
                frame = cv2.resize(frame, (CLIP_WIDTH, int(h * CLIP_WIDTH / w) // 2 * 2), interpolation=cv2.INTER_AREA)
                h, w = frame.shape[:2]
            try:
                if self.proc is None or self.proc.poll() is not None or self.size != (w, h):
                    self.close_proc()
                    self._start(w, h)
                self.proc.stdin.write(frame.tobytes())
            except Exception as error:      # broken pipe, or MemoryError when the PC is short on RAM: keep the thread
                log(f"AI view stream: {type(error).__name__}, restarting it")
                self.close_proc()
                time.sleep(2)

    def close_proc(self):
        if self.proc:
            try:
                self.proc.stdin.close()
            except OSError:
                pass
            self.proc.kill()
            self.proc = None

    def close(self):
        self.frames.put(None)
        self.close_proc()


# ===== CLIPS (25 s of video around each alert, for the human reviewer and the dashboard) =========================
STALL_EXIT_S = 30.0                    # live source: no frame for this long = the reader died, exit (and be restarted)
CLIP_PRE_S, CLIP_POST_S = 10.0, 15.0   # seconds kept before / after the moment of the crash (t_event)
CLIP_BUFFER_S = CLIP_PRE_S + 25.0      # the alert can come many seconds after the crash (verification, damage looks); ~80 MB at 30 fps
CLIP_WIDTH = 1280                      # clips are scaled down to this width: smaller file, less memory
CLIP_JPEG_Q = 80                       # frames wait in memory as JPEG: ~80 KB each at 720p instead of 2.7 MB raw


CLIP_VIEWS = ("raw", "ai")   # the camera picture as it is, and the same picture with the detector's boxes and banner


def ai_clip_name(name):
    """'x.mp4' -> 'x_ai.mp4': the AI-vision clip saved next to the camera clip."""
    return name[:-4] + "_ai.mp4"


class ClipRecorder:
    """Keeps the last CLIP_BUFFER_S of frames (JPEG in memory) and, per alert, writes the frames from CLIP_PRE_S
    before to CLIP_POST_S after the crash as H.264 MP4s that browsers play: one of the raw camera picture, one of
    the AI's view (boxes, labels, the ACCIDENT banner; '<name>_ai.mp4'). Encoding runs in ffmpeg in threads of its
    own, so the detector does not wait for it. No ffmpeg on PATH: enabled is False, nothing saved."""

    def __init__(self):
        self.ffmpeg = shutil.which("ffmpeg")
        self.enabled = bool(self.ffmpeg)
        self.buffers = {view: deque() for view in CLIP_VIEWS}     # view -> (time, jpeg bytes)
        self.open = []            # clips still collecting frames after their alert
        self.threads = []

    def add(self, t, frame, view="raw"):
        """view 'raw' is added first in a frame and closes finished clips; 'ai' (the drawn frame) follows it."""
        if not self.enabled:
            return
        h, w = frame.shape[:2]
        if w > CLIP_WIDTH:
            frame = cv2.resize(frame, (CLIP_WIDTH, int(h * CLIP_WIDTH / w) // 2 * 2), interpolation=cv2.INTER_AREA)
        ok, jpg = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, CLIP_JPEG_Q])
        if not ok:
            return
        item = (t, jpg.tobytes())
        buffer = self.buffers[view]
        buffer.append(item)
        while buffer and buffer[0][0] < t - CLIP_BUFFER_S:
            buffer.popleft()
        for clip in self.open:
            if clip["start"] <= t <= clip["end"]:
                clip["frames"][view].append(item)
        if view == "raw":
            for clip in [c for c in self.open if t >= c["end"]]:
                self._finish(clip)

    def start(self, t_event, path):
        if self.enabled:
            start = t_event - CLIP_PRE_S
            self.open.append(dict(start=start, end=t_event + CLIP_POST_S, path=Path(path),
                                  frames={view: [f for f in self.buffers[view] if f[0] >= start] for view in CLIP_VIEWS}))

    def _finish(self, clip):
        self.open.remove(clip)
        for view, frames in clip["frames"].items():
            if len(frames) < 2:
                continue
            fps = (len(frames) - 1) / max(frames[-1][0] - frames[0][0], 1e-3)   # real rate: live streams drop frames
            path = clip["path"] if view == "raw" else clip["path"].with_name(ai_clip_name(clip["path"].name))
            th = threading.Thread(target=self._encode, args=(frames, fps, path), daemon=False)
            th.start()
            self.threads.append(th)

    def _encode(self, frames, fps, path):
        tmp = path.with_suffix(".part.mp4")
        cmd = [self.ffmpeg, "-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", f"{fps:.3f}", "-c:v", "mjpeg",
               "-i", "-", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p",
               "-movflags", "+faststart", str(tmp)]
        try:
            proc = subprocess.run(cmd, input=b"".join(j for _, j in frames), capture_output=True, timeout=300)
            if proc.returncode == 0:
                tmp.replace(path)                    # appears only when complete: an uploader never sees half a file
                print(f"[CLIP] saved {path.name} ({len(frames) / fps:.0f} s, {path.stat().st_size / 1e6:.1f} MB)", flush=True)
            else:
                print(f"[CLIP] ffmpeg failed for {path.name}: {proc.stderr.decode(errors='replace')[-300:]}", flush=True)
        except (OSError, subprocess.TimeoutExpired) as error:
            print(f"[CLIP] could not write {path.name}: {error}", flush=True)

    def close(self):
        """End of the run: clips still recording are saved with what there is, then wait for the encoders."""
        for clip in list(self.open):
            self._finish(clip)
        for th in self.threads:
            th.join()


def print_summary(st, engine, fps):
    """One glance at WHY a run did or did not alert."""
    n = max(st["frames"], 1)
    secs = f" ({st['frames'] / fps:.1f} s of video)" if fps else ""
    s = engine.stats
    print("\n[summary] ------------------------------------------------------------")
    print(f"  frames processed: {st['frames']}{secs}")
    print(f"  vehicles per frame: avg {st['veh_sum'] / n:.1f}, max {st['veh_max']} | frames with no vehicle: {st['no_veh']}")
    n_ids = s["ids"] + s["relinks"]
    print(f"  vehicle tracks created: {n_ids} | re-linked after contact: {s['relinks']} | "
          f"numbering restarted on an empty road: {st['resets']} times")
    print(f"  conditions: camera-shake pauses {st['shake']} frames, low light {st['dark']}, low visibility {st['blur']}, "
          f"scene cuts {st['cuts']}")
    print(f"  frames where two vehicles touched: {st['touching']} | best pair score: {st['best']:.2f} (a hit needs {PAIR_THRESH})")
    print(f"  collision candidates: {s['candidates']} | verified: {s['verified']} | rejected: {s['rejected']} | "
          f"single-vehicle: {s['solo']} | trained-model: {s['damage']} | ALERTS: {st['alerts']}")
    hints = []
    if st["shake"] > 0.15 * n:
        hints.append(f"camera-shake pauses covered {st['shake'] / n:.0%} of the video, so crash scoring was off for that time. "
                     "This is likely a moving or shaky camera. Try --no-conditions, and note the speed logic needs a FIXED camera.")
    if st["veh_sum"] / n < 1.5:
        hints.append("very few vehicles were detected per frame. Try --conf 0.15, --imgsz 960, or a bigger model (yolo26m.pt).")
    if n_ids > 4 * max(st["veh_sum"] / n, 1) and st["frames"] > 50:
        hints.append("the tracker created many IDs for few vehicles: unstable tracking. Lower --conf (0.15) so ByteTrack "
                     "keeps weak detections, or use a larger model.")
    if st["touching"] < 0.03 * n and not hints:
        hints.append("two vehicles almost never touched in the detections. Either the crash vehicles were not detected "
                     "(see --conf / --imgsz above), or the event is not a two-vehicle contact (e.g. one car hitting a pole).")
    if s["candidates"] and not st["alerts"]:
        hints.append("collision candidates were found but rejected after contact: read the [rejected] lines above for why.")
    for h in hints:
        print("  hint: " + h)
    print("[summary] ------------------------------------------------------------\n")
    return dict(frames=st["frames"], video_seconds=round(st["frames"] / fps, 1) if fps else None,
                avg_vehicles_per_frame=round(st["veh_sum"] / n, 2), max_vehicles_per_frame=st["veh_max"],
                frames_no_vehicle=st["no_veh"], tracks_created=n_ids, relinks=s["relinks"], track_resets=st["resets"],
                shake_frames=st["shake"], low_light_frames=st["dark"], low_visibility_frames=st["blur"],
                scene_cuts=st["cuts"], touching_frames=st["touching"], best_pair_score=round(float(st["best"]), 3),
                candidates=s["candidates"], verified=s["verified"], rejected=s["rejected"], solo=s["solo"],
                damage_model_hits=s["damage"], alerts=st["alerts"], hints=hints)


def camera_of(text):
    """'rtsp://127.0.0.1:8554/CAM-010-d5237c50458c?run=1' -> 'CAM-010' ('' if there is none)."""
    m = re.search(r"CAM-\d+", text or "")
    return m[0] if m else ""


def load_profile(camera):
    """This camera's entry in PROFILES_FILE (next to this file), or {}."""
    path = Path(__file__).resolve().parent / PROFILES_FILE
    if not camera or not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8")).get(camera, {})
    except (OSError, ValueError) as e:
        log(f"{PROFILES_FILE} unreadable ({e}): no camera profile")
        return {}


def clean_source(source):
    """The source without a camera login: 'rtsp://user:pass@host/x' -> 'rtsp://host/x'. For logs and file names."""
    return re.sub(r"//[^/]*@", "//", str(source))


def save_incident(folder, source, frame, conf, ids, box, impact, info, clip=False, **more):
    """Evidence for a human reviewer: a snapshot with the crash boxed + one JSON line in incidents.jsonl.
    more: type / severity / medical priority as judged at the moment of the alert (severity can still rise)."""
    folder.mkdir(parents=True, exist_ok=True)
    source = clean_source(source)
    name = re.sub(r"[^\w.-]", "_", Path(source).stem)       # 'host:554' -> 'host_554': Windows allows no ':' in a file name
    stem = f"{time.strftime('%Y%m%d_%H%M%S')}_{name}_{info['t_event']:.1f}s"
    snap = frame.copy()
    cv2.rectangle(snap, tuple(int(v) for v in box[:2]), tuple(int(v) for v in box[2:]), (0, 0, 255), 4)
    cv2.imwrite(str(folder / f"{stem}.jpg"), snap)
    rec = dict(source=str(source), t_event=round(info["t_event"], 2), confidence=round(float(conf), 3),
               vehicles=[int(i) for i in ids], impact=round(float(impact), 2), box=[int(v) for v in box],
               reasons=info["reasons"], degraded=info["degraded"], snapshot=f"{stem}.jpg", kind=info["kind"],
               vru=bool(info["vru"]), evidence=float(info["evidence"]), clip=f"{stem}.mp4" if clip else None,
               clip_ai=f"{stem}_ai.mp4" if clip else None, **more)
    append_jsonl(folder, "incidents.jsonl", rec)
    return rec["snapshot"]


def append_jsonl(folder, name, rec):
    folder.mkdir(parents=True, exist_ok=True)
    with open(folder / name, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(rec) + "\n")


def save_final(folder, incident):
    """Where an alert ended up after INCIDENT_WATCH_S: severity, medical priority and confidence can rise after the
    alert line was written. One line in incidents_final.jsonl, joined to incidents.jsonl by 'snapshot'."""
    if folder is None or incident is None or incident.get("done"):
        return
    incident["done"] = True
    append_jsonl(folder, "incidents_final.jsonl", dict(
        snapshot=incident["snapshot"], final_severity=SEVERITY_NAMES[incident["shown"]],
        visible_damage=SEVERITY_NAMES[incident.get("dmg_seen", 0)], impact_level=SEVERITY_NAMES[incident.get("imp", 0)],
        vehicles_involved=incident.get("n_veh", len(incident["ids"])), final_medical=MEDICAL.get(incident["med"]),
        final_medical_why=incident.get("med_why"), final_confidence=round(float(incident["conf"]), 3),
        debris=bool(incident["debris"])))


EVENT_RE = re.compile(r"\[(\w+)\]\s+(-?[\d.]+)s\s+(.*)")


SEV_COLOR = {0: (0, 220, 0), 1: (0, 230, 255), 2: (0, 140, 255), 3: (0, 0, 255), 4: (200, 0, 200)}   # BGR


class UsageReporter:
    """This scanner's share of the PC, written to <incidents>/usage.json every few seconds for the gateway, which
    sends it to the dashboard's System status page: CPU and RAM of this process and its ffmpeg children (psutil),
    its GPU share (nvidia-smi pmon, summed over the same processes), the VRAM PyTorch holds, and frames per second.
    Anything it cannot read is null; without psutil it writes nothing."""

    def __init__(self, folder, st):
        try:
            import psutil
        except ImportError:
            return
        self.psutil, self.path, self.st = psutil, Path(folder) / "usage.json", st
        self.me, self.cores = psutil.Process(), psutil.cpu_count() or 1
        self.gpu_pct, self.gpu_at = None, 0.0
        threading.Thread(target=self._run, daemon=True).start()

    def _procs(self):
        """This process and its children, reusing each child's Process object: psutil's cpu_percent(None) measures
        since the previous call on the SAME object, so a fresh object every round would always read 0 (ffmpeg lost)."""
        try:
            kids = self.me.children(recursive=True)
        except self.psutil.Error:
            kids = []
        known = getattr(self, "_kids", {})
        self._kids = {p.pid: known[p.pid] if p.pid in known and known[p.pid].is_running() else p for p in kids}
        return [self.me] + list(self._kids.values())

    def _gpu(self, pids):
        """Summed SM use of these processes over one nvidia-smi sample (None without an NVIDIA GPU)."""
        if not shutil.which("nvidia-smi"):
            return None
        try:
            out = subprocess.run(["nvidia-smi", "pmon", "-c", "1", "-s", "u"], capture_output=True, text=True, timeout=10,
                                 creationflags=0x08000000 if os.name == "nt" else 0).stdout
        except (OSError, subprocess.SubprocessError):
            return None
        total = 0.0
        for line in out.splitlines():
            parts = line.split()
            if len(parts) > 3 and parts[1].isdigit() and int(parts[1]) in pids:
                total += float(parts[3]) if parts[3].replace(".", "", 1).isdigit() else 0.0
        return round(min(total, 100.0), 1)

    def _run(self):
        for p in self._procs():
            try:
                p.cpu_percent(None)   # the first call only starts the measurement
            except self.psutil.Error:
                pass
        frames0, t0 = self.st["frames"], time.time()
        while True:
            time.sleep(5)
            procs, cpu, ram = self._procs(), 0.0, 0
            for p in procs:
                try:
                    cpu += p.cpu_percent(None)
                    ram += p.memory_info().rss
                except self.psutil.Error:
                    pass
            now = time.time()
            if now - self.gpu_at >= 10:
                self.gpu_pct, self.gpu_at = self._gpu({p.pid for p in procs}), now
            torch = sys.modules.get("torch")
            vram = round(torch.cuda.memory_reserved() / 2**20) if torch is not None and torch.cuda.is_available() else None
            fps = (self.st["frames"] - frames0) / max(now - t0, 1e-6)
            frames0, t0 = self.st["frames"], now
            usage = {"at": now, "pid": self.me.pid, "cpu_percent": round(cpu / self.cores, 1), "ram_mb": round(ram / 2**20),
                     "gpu_percent": self.gpu_pct, "vram_mb": vram, "fps": round(fps, 1)}
            try:
                tmp = self.path.with_suffix(".tmp")
                tmp.write_text(json.dumps(usage), encoding="utf-8")
                os.replace(tmp, self.path)
            except OSError:
                pass


def main():
    global DAMAGE_CONF_MIN, VERIFY_S, DET_SIDE
    ap = argparse.ArgumentParser()
    ap.add_argument("source", nargs="?", default="test_video.mp4", help="video file, RTSP url, or webcam index")
    ap.add_argument("--save", help="save the annotated video to this .mp4 path")
    ap.add_argument("--weights", default=WEIGHTS, help="e.g. yolo26s.pt, yolo26n.pt, yolo11s.pt")
    ap.add_argument("--classes", default=",".join(map(str, CLASSES)),
                    help="class ids to track. COCO models: 0,2,3,5,7 (0 = person, used for motorcycle riders only). "
                         "Your own model: e.g. 0,1,2,3,4 (leave debris out)")
    ap.add_argument("--imgsz", type=int, default=IMGSZ, help="detection size; 960 finds small/distant vehicles better (slower)")
    ap.add_argument("--damage-conf", type=float, default=DAMAGE_CONF_MIN,
                    help="min confidence for a 'damaged' detection to count (raise it if healthy vehicles get flagged)")
    ap.add_argument("--conf", type=float, default=CONF, help="detection confidence; ByteTrack likes low values (0.1-0.25)")
    ap.add_argument("--verify", type=float, default=VERIFY_S,
                    help="seconds to watch post-collision behavior before alerting (default 1.0; 0 = alert immediately)")
    ap.add_argument("--no-conditions", action="store_true", help="turn off night/blur/camera-shake checks")
    ap.add_argument("--damage-weights", default=SCAN_WEIGHTS,
                    help="trained model(s) used as a second crash signal, comma-separated: accident.pt (one class "
                         "'accident', from public traffic-camera crash frames) and damage.pt (damage levels: sets the "
                         "severity). A missing file is skipped; '' = off")
    ap.add_argument("--speed", type=float, default=1.0,
                    help="playback speed for video files: 1 = real time (default), 0.5 = slow-mo, 0 = as fast as possible")
    ap.add_argument("--incidents", default="incidents",
                    help="folder for alert snapshots + incidents.jsonl ('' = don't save)")
    ap.add_argument("--no-clips", action="store_true",
                    help=f"do not save {CLIP_PRE_S + CLIP_POST_S:.0f} s video clips of each alert (needs ffmpeg) in the incidents folder")
    ap.add_argument("--no-sound", action="store_true",
                    help="do not listen to the sound track (for a stream it costs a second connection to the camera)")
    ap.add_argument("--publish", help="also send the AI's view (boxes drawn) as a live stream to this RTSP address, "
                                      "e.g. rtsp://127.0.0.1:8554/CAM-009-ai (the camera gateway does this)")
    ap.add_argument("--no-show", action="store_true", help="no video window (batch/headless runs); implies --speed 0")
    ap.add_argument("--pedestrians", action="store_true", help="also watch for vehicles hitting people on foot (off by "
                    "default; the dashboard's camera setting turns it on per camera)")
    ap.add_argument("--camera", default="", help=f"camera id for its profile in {PROFILES_FILE} "
                    "(default: the CAM-nnn in the source address, if any)")
    ap.add_argument("--debug", action="store_true",
                    help="show pair scores on screen and write debug_pairs.csv (why was/wasn't it flagged?)")
    args = ap.parse_args()
    DAMAGE_CONF_MIN, VERIFY_S, DET_SIDE = args.damage_conf, args.verify, args.imgsz
    if args.no_show and "--speed" not in sys.argv:   # an explicit --speed 1 keeps a headless demo run at real time
        args.speed = 0
    source = int(args.source) if args.source.isdigit() else args.source
    log("detect_accidents v7 (vehicle-motion logic + trained damage model + scene-cut reset + incident log)")

    # Video files: use video time (frame/fps) so results don't depend on how fast your PC runs.
    is_file = isinstance(source, str) and "://" not in source   # rtsps://, udp://, srt:// are streams too
    vid_fps = 25.0
    if is_file:
        cap = cv2.VideoCapture(source)
        reported = cap.get(cv2.CAP_PROP_FPS)
        cap.release()
        if np.isfinite(reported) and 1.0 <= reported <= 240.0:      # some files report 0, -1, NaN or absurd values
            vid_fps = float(reported)
        else:
            log(f"WARNING: video reports an unusable frame rate ({reported}); assuming 25 fps. "
                "If the speed logic looks wrong, re-encode the video with a constant frame rate.")

    wp = Path(args.weights)
    if wp.parent != Path(".") and not wp.exists():           # a path (not a downloadable name like yolo26s.pt)
        raise SystemExit(f"\nWeights file not found: {wp}\nFind your trained model with:\n"
                         "  Get-ChildItem -Recurse -Filter best.pt | Select-Object FullName, LastWriteTime")
    model, opts = load_yolo(args.weights, classes=[int(c) for c in args.classes.split(",")], conf=args.conf,
                            imgsz=args.imgsz, persist=True, tracker="bytetrack.yaml")
    log(f"model loaded: {args.weights}, conf={args.conf}")
    model.track(np.zeros((args.imgsz, args.imgsz, 3), np.uint8), **opts)     # warm-up (blank frame, finds nothing)
    log("ready - starting video")

    level_of = {cid: DAMAGE_LEVELS[n] for cid, n in model.names.items() if n in DAMAGE_LEVELS}
    if level_of:
        log("tracker model also has damage classes: " + ", ".join(f"{model.names[c]}={SEVERITY_NAMES[l]}" for c, l in level_of.items()))
    engine = AccidentEngine(level_of)
    if model.names.get(RIDER_CLS) != "person":          # your own model: its class 0 is a vehicle, not a pedestrian
        engine.rider_cls = None
    engine.two_wheel = {c for c, n in model.names.items() if n in ("motorcycle", "bicycle")}
    camera = args.camera or camera_of(str(args.source))
    profile = load_profile(camera)
    engine.pedestrians = bool(args.pedestrians or profile.get("pedestrians")) and engine.rider_cls is not None
    if engine.pedestrians:
        log(f"{camera or 'this camera'}: watching for vehicles hitting pedestrians too")
    if profile.get("scan_weights") and args.damage_weights == SCAN_WEIGHTS and Path(profile["scan_weights"]).exists():
        args.damage_weights = profile["scan_weights"]           # this camera's own crash-scene model
        log(f"{camera}: crash-scene model {args.damage_weights} (camera profile)")
    scan_models = [m for m in (load_damage_model(w.strip(), args.imgsz) for w in args.damage_weights.split(",") if w.strip()) if m]
    if profile.get("corroborate") and not scan_models:
        log(f"{camera}: its profile asks for the crash-scene model to confirm motion alerts, but no such model is "
            "loaded: motion alerts go out unconfirmed")
    elif profile.get("corroborate"):
        engine.apply_profile(profile)
        log(f"{camera}: {profile.get('why', 'many false alarms')} -> motion alerts need the crash-scene model to agree")
    sev_model = None
    if Path(SEV_WEIGHTS).exists() and SEV_WEIGHTS not in args.damage_weights:
        sev_model = load_damage_model(SEV_WEIGHTS, args.imgsz)
    sound = None
    clips = None
    if args.incidents and not args.no_clips:
        clips = ClipRecorder()
        if not clips.enabled:
            log("WARNING: ffmpeg not found on PATH: no alert video clips will be saved (snapshots still are)")
    if isinstance(source, str) and not args.no_sound and shutil.which("ffmpeg"):
        sound = SoundMonitor(source, not is_file)
    publisher = LivePublisher(args.publish) if args.publish and shutil.which("ffmpeg") else None
    draw = bool(args.save) or not args.no_show or bool(clips and clips.enabled) or bool(publisher)   # headless runs without clips skip all drawing
    monitor = None if args.no_conditions else SceneMonitor()
    incident = None
    dbg = None
    if args.debug:
        dbg = open("debug_pairs.csv", "w")
        dbg.write("time_s,vehicle_a,vehicle_b,class_a,class_b,overlap,dynamics,closing,score,new_contact,vehicles_in_frame\n")
    names = model.names                                 # class id -> name, works for any model you train
    writer, fps, t_prev, t_start = None, 0.0, time.perf_counter(), None
    flag_box, flag_until, sev_level, flag_why = None, -1.0, 0, []
    st = dict(frames=0, no_veh=0, veh_sum=0, veh_max=0, shake=0, dark=0, blur=0, touching=0, best=0.0, alerts=0, cuts=0, resets=0)
    numbered, prev_cond = False, {}
    drawn = {}      # ("v", vehicle id) / ("p", person id) -> what was last drawn for it, held DRAW_HOLD_S (drawing only)
    inc_dir = Path(args.incidents) if args.incidents else None
    if inc_dir:
        inc_dir.mkdir(parents=True, exist_ok=True)
        UsageReporter(inc_dir, st)
    src_name = str(clean_source(args.source))
    last_frame = [time.time()]
    if not is_file:
        def watchdog():
            # ultralytics' stream reader can die (e.g. MemoryError) and leave the loop "Waiting for stream" forever:
            # exit instead, so whatever started the detector (the camera gateway) starts it again
            while True:
                time.sleep(5)
                if time.time() - last_frame[0] > STALL_EXIT_S:
                    log(f"no frame from the camera for {STALL_EXIT_S:.0f} s: exiting so the scanner restarts")
                    os._exit(3)
        threading.Thread(target=watchdog, daemon=True).start()
    if isinstance(source, str) and not is_file:
        results = (r for f in LiveReader(source).frames() for r in model.track(f, **opts))   # opts has persist=True: one tracker across frames
    else:
        results = model.track(source=source, stream=True, **opts)
    for idx, r in enumerate(results):
        last_frame[0] = time.time()
        if t_start is None:
            t_start = time.perf_counter()               # playback clock starts at the first frame
        ts = idx / vid_fps if is_file else time.time()
        frame = r.orig_img.copy() if draw else r.orig_img
        if clips:
            clips.add(ts, r.orig_img)                   # the raw picture, before any boxes are drawn on it
        if r.boxes is not None and r.boxes.id is not None:
            dets = r.boxes.data.cpu().numpy()                      # x1,y1,x2,y2,id,conf,cls
        else:
            dets = np.empty((0, 7), np.float32)

        cond = monitor.update(frame) if monitor else {}
        if cond.get("cut"):
            engine.scene_cut()
            st["cuts"] += 1
            print(f"[conditions] {ts:6.1f}s  scene cut: tracking history reset", flush=True)
        for key, label in (("shake", "camera shake (crash scoring PAUSED)"), ("low_light", "low light"), ("blurry", "low visibility")):
            if bool(cond.get(key)) != bool(prev_cond.get(key)):
                print(f"[conditions] {ts:6.1f}s  {label} {'ON' if cond.get(key) else 'off'}", flush=True)
        prev_cond = dict(cond)
        found = engine.update(ts, dets, cond, small_gray(r.orig_img) if engine.view_due(ts) else None)
        dets = engine.dets                             # without pedestrians
        if len(dets):
            numbered = True
        elif numbered and engine.idle(ts):              # every vehicle has left the picture and nothing refers to one
            for tracker in model.predictor.trackers:    # any more: forget them all, the next vehicle is #1 again
                tracker.reset()
            numbered = False
            st["resets"] += 1
        look = not cond.get("shake") and engine.scan_due(ts)
        if scan_models and look:                        # no vehicle in view = nothing to look at
            found += engine.damage_scan(ts, [b for m in scan_models for b in damage_boxes(*m, r.orig_img)] if len(dets) else [])
        st["frames"] += 1
        st["no_veh"] += len(dets) == 0
        st["veh_sum"] += len(dets)
        st["veh_max"] = max(st["veh_max"], len(dets))
        st["shake"] += bool(cond.get("shake"))
        st["dark"] += bool(cond.get("low_light"))
        st["blur"] += bool(cond.get("blurry"))
        st["touching"] += bool(engine.last)
        st["best"] = max([st["best"]] + [p[1] for p in engine.last])
        for note in engine.events:
            print(note, flush=True)
            m = EVENT_RE.match(note)
            if inc_dir and m:
                append_jsonl(inc_dir, "events.jsonl", dict(source=src_name, event=m[1], t=float(m[2]), detail=m[3]))
        engine.events.clear()
        for conf, ids, box, impact, info in found:
            st["alerts"] += 1
            bang = sound.bang(info["t_event"]) if sound else None
            if bang is not None and bang >= SOUND_BANG_DB:
                conf = min(1.0, conf + SOUND_BONUS)
                info["reasons"].append(f"impact sound heard (+{bang:.0f} dB)")
            junk = engine.debris(box, info["t_event"])
            if junk is not None and junk >= DEBRIS_MIN:
                conf = min(1.0, conf + DEBRIS_BONUS)
                info["reasons"].append("debris on the road")
            flag_box, flag_until, flag_why = box, ts + INCIDENT_WATCH_S, info["reasons"]
            save_final(inc_dir, incident)               # a new alert ends the watch on the previous one
            incident = dict(start=ts, ids=set(ids), box=box, impact=impact, shown=0, med=0, looks=[], dmg=0, by_dmg=False,
                            conf=conf, t_event=info["t_event"], debris=junk is not None and junk >= DEBRIS_MIN,
                            kind=info["kind"] + (" with a motorcycle or bicycle" if info["vru"] else ""), vru=info["vru"])
            level = engine.severity(incident, ts)[0]
            med, med_why = triage(info["kind"], info["vru"], level)
            if inc_dir:
                incident["snapshot"] = save_incident(inc_dir, args.source, frame, conf, ids, box, impact, info,
                              clip=bool(clips and clips.enabled), type=incident["kind"],
                              severity=SEVERITY_NAMES[level], medical=MEDICAL[med], medical_why=med_why,
                              sound_db=None if bang is None else round(bang, 1))
                if clips:
                    clips.start(info["t_event"], inc_dir / (incident["snapshot"][:-4] + ".mp4"))
            print(f"[ALERT] {incident['kind']} at {info['t_event']:6.1f}s  confidence={conf:.2f}  "
                  f"vehicles {' and '.join(f'#{i}' for i in ids) or '(not tracked)'}  "
                  f"impact={impact:.1f} vehicle-lengths/s", flush=True)
            print("        why: " + "; ".join(info["reasons"]) + (" (night/blur: stricter thresholds)" if info["degraded"] else ""),
                  flush=True)
        sev_text = med_text = ""
        if incident and not incident["debris"] and ts - incident["start"] <= DEBRIS_WAIT_S and engine.views and engine.views[-1][0] == ts:
            if (engine.debris(incident["box"], incident["t_event"]) or 0) >= DEBRIS_MIN:    # parts come to rest after the alert
                incident["debris"], incident["conf"] = True, min(1.0, incident["conf"] + DEBRIS_BONUS)
                print(f"[DEBRIS] debris on the road at the accident: confidence now {incident['conf']:.2f}", flush=True)
        if incident and ts - incident["start"] <= INCIDENT_WATCH_S:
            if sev_model and look:                      # how damaged is what stands in the accident's box?
                hit = max((b for b in damage_boxes(*sev_model, r.orig_img)
                           if b[4] >= DAMAGE_CONF_MIN and overlap(b[:4], incident["box"])[0] >= 0.3),
                          key=lambda b: b[4], default=None)
                incident["looks"].append(hit[5] if hit else 0)
                seen = [l for l in incident["looks"] if l]
                if len(seen) >= max(SEV_MIN_LOOKS, SEV_SHARE * len(incident["looks"])):
                    incident["dmg"] = max(incident["dmg"], max(set(seen), key=seen.count))
            level, dmg, imp, n_veh = engine.severity(incident, ts)
            if bool(dmg) == incident["by_dmg"]:         # severity never falls, except once: when damage becomes
                level = max(level, incident["shown"])   # visible, it replaces the estimate from speed
            incident["by_dmg"] = bool(dmg)
            if level != incident["shown"] or incident["shown"] == 0:
                incident["shown"] = level
                print(f"[SEVERITY] {SEVERITY_NAMES[level]}  (visible damage: {SEVERITY_NAMES[dmg]}, "
                      f"impact: {SEVERITY_NAMES[imp]}, vehicles involved: {max(n_veh, len(incident['ids']))})", flush=True)
            med, med_why = triage(incident["kind"].split(" with ")[0], incident["vru"], level)
            if med != incident["med"]:
                incident["med"] = med
                print(f"[MEDICAL] {MEDICAL[med]}: {med_why}", flush=True)
            sev_text = f" - SEVERITY: {SEVERITY_NAMES[level]}"
            med_text = f"MEDICAL: {MEDICAL[med]} - {med_why} | {incident['kind']}"
            sev_level = level
            incident.update(dmg_seen=dmg, imp=imp, n_veh=max(n_veh, len(incident["ids"])), med_why=med_why)
        if incident and ts - incident["start"] > INCIDENT_WATCH_S:
            save_final(inc_dir, incident)

        for x1, y1, x2, y2, tid, _c, cls in dets if draw else ():
            cid = engine.canon(tid)
            dmg = engine.tracks[cid].dmg if cid in engine.tracks else 0
            kind = names.get(int(cls), "")
            kind = "rider" if int(cls) == RIDER_CLS else kind     # people are tracked only as motorcycle riders
            label = f"{kind} #{cid}".strip() + (f" {SEVERITY_NAMES[dmg].lower()} damage" if dmg else "")
            drawn[("v", cid)] = (ts, (x1, y1, x2, y2), label, SEV_COLOR[dmg], (0, 220, 0), 2, 0.6)
        for x1, y1, x2, y2, tid, *_ in engine.walkers if draw else ():   # people on foot: a thin box, never part of crash scoring
            drawn[("p", int(tid))] = (ts, (x1, y1, x2, y2), "person", (255, 200, 0), (255, 200, 0), 1, 0.5)
        # Drawing only: a box the tracker missed for a frame or two stays up DRAW_HOLD_S, so labels do not blink.
        for key, (seen, (x1, y1, x2, y2), label, box_color, text_color, width, scale) in list(drawn.items()):
            if ts - seen > DRAW_HOLD_S or ts < seen:      # gone (or the clip restarted): drop it
                del drawn[key]
                continue
            cv2.rectangle(frame, (int(x1), int(y1)), (int(x2), int(y2)), box_color, width)
            cv2.putText(frame, label, (int(x1), int(y1) - 5), cv2.FONT_HERSHEY_SIMPLEX, scale, text_color, width)
        for s in engine.sites if draw else ():          # what the damage model keeps seeing at one spot
            if len(s["hits"]) >= DMG_MIN_SCANS and s["level"]:   # only a damage level, not an unconfirmed "accident?" guess
                x1, y1, x2, y2 = (int(v) for v in s["box"])
                cv2.rectangle(frame, (x1, y1), (x2, y2), SEV_COLOR[s["level"]], 3)
                cv2.putText(frame, f"{SEVERITY_NAMES[s['level']].lower()} damage", (x1, y2 + 20),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.6, SEV_COLOR[s["level"]], 2)
        if args.debug:
            for ubox, sc, ids, cl, o, dy, cs, nc in engine.last:
                if draw:
                    cv2.rectangle(frame, tuple(int(v) for v in ubox[:2]), tuple(int(v) for v in ubox[2:]), (0, 255, 255), 1)
                    cv2.putText(frame, f"s={sc:.2f} ov={o:.2f} dyn={dy:.2f} cl={cs:.2f}{' NEW' if nc else ''}",
                                (int(ubox[0]), int(ubox[3]) + 18), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 255), 2)
                dbg.write(f"{ts:.2f},{ids[0]},{ids[1]},{names.get(cl[0], cl[0])},{names.get(cl[1], cl[1])},"
                          f"{o:.3f},{dy:.3f},{cs:.3f},{sc:.3f},{int(nc)},{len(dets)}\n")
        if not draw:
            continue
        if flag_box is not None and ts < flag_until:
            cv2.rectangle(frame, tuple(int(v) for v in flag_box[:2]), tuple(int(v) for v in flag_box[2:]), (0, 0, 255), 4)
            bar = SEV_COLOR[sev_level] if sev_text else (0, 0, 200)
            cv2.rectangle(frame, (0, 0), (frame.shape[1], 85), (40, 40, 40) if sev_level == 1 else bar, -1)
            cv2.putText(frame, "ACCIDENT DETECTED" + sev_text, (15, 38), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (255, 255, 255), 3)
            cv2.putText(frame, med_text[:110], (15, 72), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 2)
            if flag_why:
                cv2.putText(frame, "; ".join(flag_why[:2])[:110], (15, 108), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 2)
        if engine.pending:
            cv2.putText(frame, "verifying possible collision...", (15, 135), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 200, 255), 2)
        notes = [txt for key, txt in (("shake", "CAMERA SHAKE - crash scoring paused"), ("low_light", "LOW LIGHT - stricter"),
                                      ("blurry", "LOW VISIBILITY - stricter")) if cond.get(key)]
        if notes:
            cv2.putText(frame, "Conditions: " + ", ".join(notes), (15, frame.shape[0] - 50),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 165, 255), 2)

        now = time.perf_counter()
        fps = 0.9 * fps + 0.1 / max(now - t_prev, 1e-6)
        t_prev = now
        cv2.putText(frame, f"{fps:.0f} FPS | {len(dets)} vehicles", (15, frame.shape[0] - 15),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.9, (0, 255, 255), 2)
        if clips:
            clips.add(ts, frame, "ai")                  # the AI's view of the same moment, for the "AI vision" clip
        if publisher:
            publisher.add(frame)

        if args.save:
            if writer is None:
                h, w = frame.shape[:2]
                writer = cv2.VideoWriter(args.save, cv2.VideoWriter_fourcc(*"mp4v"), vid_fps, (w, h))
            writer.write(frame)
        wait_ms = 1
        if is_file and args.speed > 0:                  # pace video files to the clock like a live camera
            due = t_start + (idx + 1) / (vid_fps * args.speed)
            wait_ms = max(1, int((due - time.perf_counter()) * 1000))
            if time.perf_counter() - due > 0.25:
                cv2.putText(frame, "behind real-time", (15, 160), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 140, 255), 2)
        if args.no_show:
            continue
        h, w = frame.shape[:2]
        cv2.imshow("detect_accidents", cv2.resize(frame, (960, int(h * 960 / w))) if w > 960 else frame)
        if cv2.waitKey(wait_ms) & 0xFF == ord("q"):
            break

    if sound:
        sound.proc.kill()
    if clips:
        clips.close()
    if writer:
        writer.release()
    if publisher:
        publisher.close()
    if dbg:
        dbg.close()
        log("wrote debug_pairs.csv")
    if not args.no_show:
        cv2.destroyAllWindows()
    if t_start is not None and args.speed <= 0:
        log(f"processing speed: {st['frames'] / max(time.perf_counter() - t_start, 1e-6):.0f} frames/s")
    save_final(inc_dir, incident)                       # run ended inside an alert's watch window
    run = print_summary(st, engine, vid_fps if is_file else None)
    if inc_dir:
        append_jsonl(inc_dir, "runs.jsonl", dict(source=src_name, finished=time.strftime("%Y-%m-%dT%H:%M:%S"), **run))
    log("done")


if __name__ == "__main__":
    main()