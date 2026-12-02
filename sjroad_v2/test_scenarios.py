"""test_scenarios.py - does the accident logic flag real accidents AND stay quiet on traffic that only LOOKS like one?

    python test_scenarios.py

No GPU, camera or video needed: it replays synthetic vehicle tracks (with detector noise) through the engine in
detect_accidents.py. A pass here proves the LOGIC behaves as designed. It is NOT an accuracy measurement: real
accuracy needs real accident and normal-traffic clips (see evaluate.py).
"""
import sys
from collections import deque
from pathlib import Path

import numpy as np

SRC = (Path(__file__).parent / "detect_accidents.py").read_text(encoding="utf-8")
ns = {"np": np, "deque": deque, "Path": Path}
exec(SRC[SRC.index("# ---- accident tuning"):SRC.index("# ===== ENGINE END")], ns)
try:
    import cv2
    ns["cv2"] = cv2
    exec(SRC[SRC.index("# ===== SCENE MONITOR START"):SRC.index("# ===== SCENE MONITOR END")], ns)
except ImportError:
    cv2 = None

FPS = 25
CAR = (100, 60)
SEED = 0          # detector-noise seed; main() runs every scenario over many seeds


# ---------------------------------------------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------------------------------------------
def build(vehs, n=150, jitter=1.0, seed=None, conf=0.85):
    """vehs: list of (pos_fn(k) -> (x, y, w, h[, conf, class]) or None, id or id_fn(k) -> id or None). Adds detector noise."""
    rng = np.random.default_rng(SEED if seed is None else seed)
    frames = []
    for k in range(n):
        f = {}
        for pos_fn, id_fn in vehs:
            vid = id_fn(k) if callable(id_fn) else id_fn
            p = pos_fn(k)
            if vid is None or p is None:
                continue
            x, y, w, h = p[:4]
            c = p[4] if len(p) > 4 else conf
            f[vid] = (x + rng.normal(0, jitter), y + rng.normal(0, jitter), w, h, p[5] if len(p) > 5 else 2,
                      float(np.clip(c + rng.normal(0, 0.03), 0.05, 0.99)))
        frames.append(f)
    return frames


def dets(objs):
    return np.array([[x, y, x + w, y + h, t, c, k] for t, (x, y, w, h, k, c) in objs.items()], np.float32).reshape(-1, 7)


def run(frames, cond=None, profile=None):
    """frames from build(), or (frames, scan[, view]) where scan(k) -> damaged-vehicle boxes the damage model reports at
    frame k and view(k) -> the small grey picture of frame k (see painted()); profile = a camera_profiles.json entry"""
    frames, scan, view = (tuple(frames) + (None, None))[:3] if isinstance(frames, tuple) else (frames, None, None)
    eng, alerts, notes = ns["AccidentEngine"](), [], []
    eng.apply_profile(profile)
    for k, objs in enumerate(frames):
        c = cond(k) if callable(cond) else cond
        alerts += eng.update(k / FPS, dets(objs), c, view(k) if view else None)
        if scan and eng.scan_due(k / FPS):
            alerts += eng.damage_scan(k / FPS, scan(k))
        notes += eng.events
        eng.events.clear()
    return alerts, notes


def touch(a, b):
    return min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0]) > 8 and min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1]) > 8


# ---------------------------------------------------------------------------------------------------------------
# TRUE accidents (expect exactly 1 alert)
# ---------------------------------------------------------------------------------------------------------------
def t_stop_dead():
    """car at 3 vehicle-lengths/s hits a stationary car and stops dead"""
    return build([(lambda k: (min(12 * k, 340), 100, *CAR), 1), (lambda k: (400, 100, *CAR), 2)])


def moto_geometry():
    cars, bikes, f0, my = [], [], None, None
    for k in range(150):
        car = (6.0 * k, 100, 120, 70)
        by = 340 - 8.5 * k if f0 is None else my
        bike = (250, by, 40, 70)
        if f0 is None and touch(car, bike):
            f0, my = k, by
        cars.append(car)
        bikes.append(bike)
    return cars, bikes, f0


def t_moto_car(switch):
    """motorcycle rides into a car's side and stops; the tracker may lose both and re-number them (switch=True)"""
    cars, bikes, f0 = moto_geometry()
    def ids(a, b):
        return lambda k: a if (not switch or k <= f0) else (None if k <= f0 + 4 else b)
    return build([(lambda k: cars[k], ids(4, 12)), (lambda k: bikes[k], ids(9, 11))])


def t_rear_end():
    """car at 3 L/s rear-ends a stationary car; the struck car is shoved forward, the striker slows"""
    def a(k): return (12 * k if k <= 27 else 324 + 4 * (k - 27), 100, *CAR)
    def b(k): return (400 if k <= 27 else 400 + 6 * (k - 27), 100, *CAR)
    return build([(a, 1), (b, 2)])


def t_spin_out():
    """striking car stops and spins (its box changes shape); the other car is nudged"""
    def a(k):
        j = max(0, k - 27)
        s = min(j, 6) / 6.0
        return (min(12 * k, 324) + 2 * min(j, 4), 100, 100 - 30 * s, 60 + 30 * s)
    def b(k): return (400 + 2 * max(0, k - 27), 100, *CAR)
    return build([(a, 1), (b, 2)])


def t_side_impact_bounce():
    """car crossing upward is hit from the side and knocked back down-right; neither car slows below half speed,
    so only the change-of-direction evidence (BOUNCE_DEG) can verify it"""
    def a(k): return (12 * k if k <= 27 else 324 + 9 * (k - 27), 100, *CAR)
    def b(k): return (360 + 6 * max(0, k - 27), 346 - 8 * k if k <= 27 else 130 + 6 * (k - 27), *CAR)
    return build([(a, 1), (b, 2)])


def t_two_boxes_one_vehicle():
    """after the impact the tracker re-numbers the striker (id 10), drops it for a frame, and in that frame puts a
    second, new id (11) on the struck car. Both ids must not end up feeding the striker's track."""
    a_id = lambda k: 1 if k <= 27 else (None if k <= 30 or k == 34 else 10)
    dup = lambda k: (406, 102, *CAR) if k == 34 else ((400, 100, *CAR) if k > 34 else None)
    return build([(lambda k: (min(12 * k, 324), 100, *CAR), a_id),
                  (lambda k: (400, 100, *CAR), lambda k: 2 if k <= 34 else None), (dup, 11)])


def t_head_on():
    """two cars approach each other at 2 L/s and both stop on contact"""
    return build([(lambda k: (min(8 * k, 320), 100, *CAR), 1), (lambda k: (max(700 - 8 * k, 380), 100, *CAR), 2)])


# ---------------------------------------------------------------------------------------------------------------
# FALSE alarms (expect 0 alerts) - the situations from the design checklist
# ---------------------------------------------------------------------------------------------------------------
def f_heavy_traffic():
    vehs = [((lambda i: lambda k: (30 + 85 * i + 2 * k, 100, *CAR))(i), i + 1) for i in range(6)]
    vehs += [((lambda i: lambda k: (560 - 90 * i - 1.5 * k, 135, *CAR))(i), 20 + i) for i in range(4)]
    return build(vehs, n=200)


def f_hard_braking_alone():
    """emergency braking (about 1 g, side view) on an empty road"""
    def a(k):
        x = 0.0
        for j in range(k):
            x += 12.0 if j < 40 else max(0.0, 12.0 - 0.35 * (j - 40))
        return (x, 100, *CAR)
    return build([(a, 1)], n=200)


def f_hard_braking_front_view():
    """1 g braking as seen head-on (apparent decel about 5.6 L/s^2), coming to rest right behind a stopped car with a
    ~38% box overlap caused by perspective - the classic false alarm"""
    def a(k):
        x = 0.0
        for j in range(k):
            x += 12.0 if j < 24 else max(0.0, 12.0 - 0.9 * (j - 24))
        return (x, 100, *CAR)
    return build([(a, 1), (lambda k: (430, 100, *CAR), 2)], n=200)


def f_moto_overtaking():
    """motorcycle passes a car in the next lane, boxes overlap ~45% while passing"""
    return build([(lambda k: (5 * k, 100, 120, 70), 1), (lambda k: (11 * k - 300, 125, 40, 70), 2)], n=150)


def f_fast_turn():
    """car makes a sharp 70-degree turn (fast, tight) past a stopped car, overlapping it ~40% in the image, and
    keeps going. The sharp turn looks like a crash for a moment; only the post-contact check clears it."""
    pos, x, y = [], 0.0, 100.0
    for k in range(150):
        th = np.radians(-70 * np.clip((k - 40) / 20.0, 0, 1))
        x += 8 * np.cos(th)
        y += 8 * np.sin(th)
        pos.append((x, y))
    return build([(lambda k: (pos[k][0], pos[k][1], *CAR), 1), (lambda k: (330, 55, *CAR), 2)])


def f_swerve_through_overlap():
    """car makes a very abrupt 75-degree swerve while its box overlaps a stopped car's box by ~50% (perspective) and
    carries on at full speed. Looks like an impact for a moment: this is what the post-collision check is for."""
    pos, x, y = [], 0.0, 100.0
    for k in range(150):
        th = np.radians(-75 * np.clip((k - 22) / 8.0, 0, 1))
        x += 12 * np.cos(th)
        y += 12 * np.sin(th)
        pos.append((x, y))
    return build([(lambda k: (pos[k][0], pos[k][1], *CAR), 1), (lambda k: (340, 40, *CAR), 2)])


def f_gentle_stop_at_intersection():
    """4 cars brake gently (about 1 L/s^2) to a stop in a queue, boxes overlapping 25% - ordinary intersection stop"""
    vehs = []
    for i in range(4):
        def pos(k, i=i):
            x = 0.0
            for j in range(k):
                x += max(0.0, 8.0 - 0.17 * j)
            return (x + 78 * (3 - i) * 0 + 75 * (3 - i) - 0 * i, 100, *CAR)
        vehs.append((pos, i + 1))
    return build(vehs, n=200)


def f_congestion():
    """stationary jam, boxes overlapping"""
    return build([((lambda i: lambda k: (60 + 80 * i, 100 + 12 * (i % 2), *CAR))(i), i + 1) for i in range(8)], n=200)


def f_blind_spot():
    """a car vanishes behind an obstacle for 0.6 s and comes back with a NEW tracker id right beside a stopped car"""
    def a(k): return (12 * k, 100, *CAR)
    return build([(a, lambda k: 1 if k < 28 else (None if k < 43 else 7)), (lambda k: (430, 112, *CAR), 2)], n=120)


def f_ghost_detections():
    """shadows/reflections: short-lived, low-confidence phantom boxes appear on top of a moving car"""
    vehs = [(lambda k: (12 * k, 100, *CAR), 1)]
    for g in range(5):
        start = 15 + 22 * g
        vehs.append(((lambda s: lambda k: (12 * k - 25, 105, 90, 55, 0.38) if s <= k < s + 12 else None)(start), 100 + g))
    return build(vehs, n=150)


def f_ghost_handover():
    """test_video_6: a 0.3 s phantom box on a truck's cab vanishes, then the detector starts boxing the WHOLE truck (2x
    wider, flickering) beside a parked van. Re-linking the two made the box centre jump: a fake crash stop."""
    def truck(k): return (270, 197, 250, 130, 0.42) if k in (50, 58, 59, 60, 61, 66, 67) or k >= 70 else None
    return build([(lambda k: (84, 272, 344, 246, 0.65), 4), (lambda k: (min(300 + 1.2 * k, 376), 228, 130, 95, 0.55), 25),
                  (lambda k: (431, 218, 113, 68, 0.43) if 40 <= k < 48 else None, 30), (truck, 32)], n=120)


def swallowed(rider_cls, grow=True, n=110):
    """test_video_6: a motorcycle rides into the front of a slow car. Its track ends 2 frames after the boxes touch.
    rider_cls(k) -> class of its box at frame k; grow: the car's box contains the wreck afterwards."""
    def car(k):
        x = 200 + 3 * min(k, 45) + 1.5 * max(0, min(k, 65) - 45)
        return (x, 95, 135, 80) if k >= 45 and grow else (x, 100, *CAR)
    return build([(car, 1), (lambda k: (760 - 8 * k, 95, 30, 70, 0.7, rider_cls(k)) if k < 45 else None, 2)], n=n)


def painted(frames, unseen=lambda k: None):
    """view(k) for run(): a 1280x720 scene as the 320x180 grey picture the engine gets. Grey road, every detected box
    dark, plus unseen(k) -> (x, y, w, h) of something that is there but NOT detected (a vehicle lying on its side)."""
    def view(k):
        g = np.full((180, 320), 120, np.uint8)
        for x, y, w, h, *_ in list(frames[k].values()) + ([unseen(k)] if unseen(k) else []):
            g[int(y / 4):int((y + h) / 4), int(x / 4):int((x + w) / 4)] = 40
        return g, 1280, 720
    return view


def t_rolled_over():
    """test_video_2: a vehicle drives along, tips over and is no longer detected, but it still lies there"""
    frames = build([(lambda k: (100 + 6 * k, 300, *CAR) if k < 60 else None, 1)], n=140)
    return frames, None, painted(frames, lambda k: (450, 305, 110, 55) if k >= 60 else None)


def f_drove_on_undetected():
    """the detector loses a vehicle that simply keeps driving: the spot where its box ended is empty road again"""
    frames = build([(lambda k: (100 + 6 * k, 300, *CAR) if k < 60 else None, 1)], n=140)
    return frames, None, painted(frames, lambda k: (100 + 6 * k, 300, *CAR) if k >= 60 else None)


def f_parked_box_flickers_off():
    """a car parks, stands there, and later its box flickers off for good: it had not been driving"""
    frames = build([(lambda k: (100 + 6 * min(k, 40), 300, *CAR) if k < 100 else None, 1)], n=170)
    return frames, None, painted(frames, lambda k: (340, 300, *CAR) if k >= 100 else None)


def t_rider_swallowed():
    """the detector calls the motorcycle 'person' (class 0) once it comes towards the camera: still the same vehicle"""
    return swallowed(lambda k: 3 if k < 20 else 0)


def f_pedestrian_into_car():
    """the same boxes, but the track was never a vehicle: a pedestrian stepping behind a car is not a road crash"""
    return swallowed(lambda k: 0)


def f_hidden_behind_vehicle():
    """a motorcycle rides behind a slow car and stays hidden: the car's box does not change"""
    return swallowed(lambda k: 3, grow=False)


def f_night_noise():
    """night: noisy boxes and low confidence, two cars side by side overlapping, different speeds"""
    return build([(lambda k: (10 * k, 100, *CAR), 1), (lambda k: (8 * k - 80, 130, *CAR), 2)],
                 n=120, jitter=4.0, conf=0.42)


def f_passing_vehicles():
    """a car overtakes another in the next lane; boxes overlap ~33% for about a second"""
    return build([(lambda k: (4 * k, 100, *CAR), 1), (lambda k: (8 * k - 200, 120, *CAR), 2)], n=150)


def f_passby_id_swap():
    def a(k): return (15 * k, 100, *CAR)
    def b(k): return (15 * k + 20, 130, *CAR)
    swap = lambda k, x, y: x if k < 40 else (None if k < 43 else y)
    return build([(a, lambda k: swap(k, 1, 7)), (b, lambda k: swap(k, 2, 8))], n=80)


def f_camera_shake():
    """camera shakes: every box moves together by +-10 px per frame (flagged by the scene monitor)"""
    rng = np.random.default_rng(3 + SEED)
    shake = rng.normal(0, 10, (150, 2))
    return build([(lambda k: (12 * k + shake[k][0] if k < 60 else 720 + shake[k][0], 100 + shake[k][1], *CAR), 1),
                  (lambda k: (12 * k - 20 + shake[k][0] if k < 60 else 700 + shake[k][0], 125 + shake[k][1], *CAR), 2)])


# ---------------------------------------------------------------------------------------------------------------
# damage model as a crash signal: scan(k) = what the damage model reports (x1, y1, x2, y2, confidence, level)
# ---------------------------------------------------------------------------------------------------------------
def dmg(x, y, w=CAR[0], h=CAR[1], conf=0.7, level=2):
    return (x, y, x + w, y + h, conf, level)


def t_wall_crash():
    """one car drives into a wall and stops dead: no second vehicle, so only the damage model can flag it"""
    return build([(lambda k: (min(12 * k, 480), 100, *CAR), 1)]), lambda k: [dmg(480, 100)] if k >= 44 else []


def t_blip_then_crash():
    """the model blips once on the empty road right after the video starts; seconds later a car really crashes at
    that very spot. The blip must not make the spot an 'old wreck'."""
    return (build([(lambda k: (min(12 * k, 480), 100, *CAR), 1)]),
            lambda k: [dmg(480, 100)] if k == 5 or k >= 44 else [])


def f_tracker_loses_both():
    """two cars collide and the tracker loses BOTH at impact, before either is seen braking; the model then sees a
    wreck. ACCEPTED MISS since 2026-11: with no tracked hard stop the model alone is not trusted (DMG_BRAKE), because
    at intersections it sees 'crash scenes' in ordinary queues (3 false alarms in 57 min of normal traffic)."""
    gone = lambda i: (lambda k: i if k <= 27 else None)
    frames = build([(lambda k: (12 * k, 100, *CAR), gone(1)), (lambda k: (400, 100, *CAR), gone(2))])
    return frames, lambda k: [dmg(350, 95, 170, 70)] if k >= 30 else []


def f_old_wreck():
    """a wreck stands at the roadside from the first frame while traffic drives past it"""
    return build([(lambda k: (12 * k - 200, 100, *CAR), 1), (lambda k: (12 * k - 900, 100, *CAR), 2)]), lambda k: [dmg(400, 170)]


def f_healthy_car_misread():
    """the damage model wrongly calls a normally driving car damaged, for seconds, as it moves along"""
    return build([(lambda k: (6 * k, 100, *CAR), 1)]), lambda k: [dmg(6 * k, 100)] if k >= 30 else []


def f_damage_glitches():
    """a car brakes to a normal stop; the damage model flickers 'damaged' on it in single scans"""
    frames = f_gentle_stop_at_intersection()
    return frames, lambda k: [dmg(frames[k][4][0], 100)] if k in (60, 100, 140) else []


def f_parked_misread():
    """a parked car is steadily misread as damaged while another car simply drives past it in the next lane"""
    frames = build([(lambda k: (12 * k, 100, *CAR), lambda k: 1 if k < 100 else None), (lambda k: (400, 170, *CAR), 2)])
    return frames, lambda k: [dmg(400, 170)] if k >= 40 else []


# ---------------------------------------------------------------------------------------------------------------
# single-vehicle crashes: nothing else in the picture, no damage model
# ---------------------------------------------------------------------------------------------------------------
def t_solo_wall():
    """one car drives into a wall at 3 L/s: stops dead and its box changes shape (crumpled / slewed round)"""
    return build([(lambda k: (min(12 * k, 480), 100, *CAR) if k <= 40 else (490, 90, 70, 80), 1)])


def f_solo_brake_small_shape_change():
    """emergency stop on an empty road; the box gets 12 % narrower as the nose dips behind a kerb. Not a crash."""
    def a(k):
        x = sum(12.0 if j < 40 else max(0.0, 12.0 - 2.0 * (j - 40)) for j in range(k))
        return (x, 100, 100 - 12 * min(max(k - 40, 0), 6) / 6, 60)
    return build([(a, 1)])


def f_solo_turn_and_park():
    """a car slows down gently over 2 s while turning into a parking bay (its box goes from wide to tall) and stops"""
    def a(k):
        x = sum(max(0.0, 8.0 - 0.16 * j) for j in range(k))
        s = min(max(k - 10, 0), 40) / 40.0
        return (x, 100, 100 - 45 * s, 60 + 35 * s)
    return build([(a, 1)])


def f_solo_leaves_frame():
    """a car drives out of the picture: its box is cut off by the border, shrinks, then is gone"""
    def a(k):
        w = 100 - 14 * max(k - 30, 0)
        return (min(12 * k, 360) + (100 - max(w, 0)), 100, w, 60) if w >= 16 else None
    return build([(a, 1)])


TRUE_CASES = [
    ("[single vehicle] car hits a wall: dead stop + box changes shape", t_solo_wall, None),
    ("[damage model] car hits a wall, stops dead, visibly damaged", t_wall_crash, None),
    ("[damage model] stray blip at the start, real crash there later", t_blip_then_crash, None),
    ("car hits stationary car, stops dead", t_stop_dead, None),
    ("motorcycle hits car (stable tracker ids)", lambda: t_moto_car(False), None),
    ("motorcycle hits car (tracker re-numbers both)", lambda: t_moto_car(True), None),
    ("rear-end shove", t_rear_end, None),
    ("striker spins out (shape change)", t_spin_out, None),
    ("head-on, both stop", t_head_on, None),
    ("tracker puts two new ids near the striker after impact", t_two_boxes_one_vehicle, None),
    ("side impact, struck car knocked back", t_side_impact_bounce, None),
    ("motorcycle (seen as 'person') vanishes into a car at impact", t_rider_swallowed, None),
    ("vehicle rolls over: no longer detected, still lying there", t_rolled_over, None),
]
FALSE_CASES = [
    ("[single vehicle] emergency stop, box barely changes", f_solo_brake_small_shape_change, None),
    ("[single vehicle] gentle turn into a parking bay", f_solo_turn_and_park, None),
    ("[single vehicle] car drives out of the picture", f_solo_leaves_frame, None),
    ("[damage model] old wreck visible from the first frame", f_old_wreck, None),
    ("[damage model] wreck seen, but no vehicle was tracked braking (accepted miss)", f_tracker_loses_both, None),
    ("[damage model] healthy driving car misread as damaged", f_healthy_car_misread, None),
    ("[damage model] one-scan glitches on a car that braked normally", f_damage_glitches, None),
    ("[damage model] parked car misread while another drives past", f_parked_misread, None),
    ("abrupt swerve through overlap, then carries on  [exercises verification]", f_swerve_through_overlap, None),
    ("heavy traffic, overlapping vehicles", f_heavy_traffic, None),
    ("emergency braking, empty road", f_hard_braking_alone, None),
    ("1 g braking behind a stopped car (perspective overlap)", f_hard_braking_front_view, None),
    ("motorcycle overtaking", f_moto_overtaking, None),
    ("fast tight turn past a stopped car", f_fast_turn, None),
    ("gentle stop at an intersection queue", f_gentle_stop_at_intersection, None),
    ("traffic congestion (stationary jam)", f_congestion, None),
    ("vehicle through a blind spot, new tracker id", f_blind_spot, None),
    ("shadows / reflections (ghost detections)", f_ghost_detections, None),
    ("phantom box replaced by a bigger flickering one, parked van", f_ghost_handover, None),
    ("pedestrian steps behind a car whose box then grows", f_pedestrian_into_car, None),
    ("motorcycle rides behind a slow car and stays hidden", f_hidden_behind_vehicle, None),
    ("detector loses a vehicle that keeps driving", f_drove_on_undetected, None),
    ("parked car whose box flickers off for good", f_parked_box_flickers_off, None),
    ("night, noisy low-confidence boxes", f_night_noise, {"low_light": True}),
    ("vehicles passing each other", f_passing_vehicles, None),
    ("side-by-side cars, tracker ids swap", f_passby_id_swap, None),
    ("camera shake (monitor flags it)", f_camera_shake, {"shake": True}),
]


# ---------------------------------------------------------------------------------------------------------------
# scene monitor checks
# ---------------------------------------------------------------------------------------------------------------

# ---------------------------------------------------------------------------------------------------------------
# pedestrians (camera setting "pedestrians": true). A person box is (x, y, w, h, conf, 0): class 0 = COCO person
# ---------------------------------------------------------------------------------------------------------------
WALKER, LYING = (20, 50), (50, 20)
PEDS = {"pedestrians": True}


def p_hit_stop():
    """car at 3 lengths/s hits a person standing on the road, stops hard; the person falls and lies there"""
    def car(k): return (min(12 * k, 320), 110, *CAR)
    def person(k): return (400, 120, *WALKER, 0.8, 0) if k <= 27 else (405, 150, *LYING, 0.7, 0)
    return build([(car, 1), (person, 50)])


def p_hit_run():
    """car hits a person and drives on; the person is thrown forward, then lies on the road"""
    def car(k): return (12 * k, 110, *CAR)
    def person(k):
        if k <= 26: return (400, 120, *WALKER, 0.8, 0)
        if k <= 34: return (400 + 8 * (k - 26), 125 + 3 * (k - 26), 30, 40, 0.6, 0)
        return (470, 150, *LYING, 0.7, 0)
    return build([(car, 1), (person, 50)])


def p_brake_for_walker():
    """a car brakes hard for a person crossing; the person walks on, upright"""
    def car(k): return (min(12 * k, 300), 110, *CAR)
    def person(k): return (395, 180 - 1.5 * k, *WALKER, 0.8, 0)
    return build([(car, 1), (person, 50)])


def p_passes_in_front():
    """a car drives past in front of a person standing further back (their feet are well above the car's bottom)"""
    def car(k): return (12 * k, 110, *CAR)
    def person(k): return (400, 60, *WALKER, 0.8, 0)
    return build([(car, 1), (person, 50)])


def p_boards_jeepney():
    """a jeepney slows to a stop next to a person, who then steps in and is not seen again"""
    def jeep(k): return (min(8 * k, 300), 100, 160, 70)
    def person(k): return (440, 120, *WALKER, 0.8, 0) if k <= 60 else None
    return build([(jeep, 1), (person, 50)])


def p_sitting_kerb():
    """a person already sitting low on the kerb; a car drives close past"""
    def car(k): return (12 * k, 110, *CAR)
    def person(k): return (400, 145, 30, 25, 0.7, 0)
    return build([(car, 1), (person, 50)])


def p_rider():
    """a motorcycle rider (person box sitting on the motorcycle) with pedestrian mode on: still a rider, not a walker"""
    def car(k): return (12 * k, 110, *CAR)
    def bike(k): return (300 - 4 * k, 120, 40, 50, 0.8, 3)
    def rider(k): return (300 - 4 * k, 95, 30, 50, 0.8, 0)
    return build([(car, 1), (bike, 7), (rider, 50)])


def scene_checks():
    if cv2 is None:
        return [("scene monitor", None, "skipped: install opencv-python")]
    rng = np.random.default_rng(1)
    base = rng.integers(20, 200, (180, 320, 3), dtype=np.uint8)
    for _ in range(40):
        x, y = int(rng.integers(0, 280)), int(rng.integers(0, 150))
        cv2.rectangle(base, (x, y), (x + int(rng.integers(10, 40)), y + int(rng.integers(10, 30))),
                      tuple(int(c) for c in rng.integers(0, 255, 3)), -1)
    out = []

    def last(frames):
        m = ns["SceneMonitor"]()
        r = {}
        for f in frames:
            r = m.update(f)
        return r

    steady = []
    for k in range(60):
        f = base.copy()
        cv2.rectangle(f, (10 + 3 * k, 80), (50 + 3 * k, 110), (0, 0, 255), -1)       # one vehicle driving through
        steady.append(f)
    r = last(steady)
    out.append(("steady camera, one moving vehicle", not (r["shake"] or r["low_light"] or r["blurry"]), str(r)))

    shaky = [cv2.warpAffine(base, np.float32([[1, 0, 6 * (-1) ** k], [0, 1, 3 * (-1) ** k]]), (320, 180)) for k in range(30)]
    r = last(shaky)
    out.append(("camera shake detected", r["shake"] and not r["cut"], str(r)))

    other = np.ascontiguousarray(base[::-1, ::-1])                 # a different-looking view
    r = last(steady[:30] + [other])
    out.append(("scene cut detected (video jumps to another camera)", r["cut"], str(r)))
    out.append(("no scene cut on a steady camera", not last(steady)["cut"], ""))

    r = last([(base * 0.12).astype(np.uint8)] * 40)
    out.append(("night / low light detected", r["low_light"], str(r)))

    r = last([base] * 260 + [cv2.GaussianBlur(base, (17, 17), 0)] * 30)
    out.append(("blur / low visibility detected (vs this camera's normal)", r["blurry"], str(r)))
    return out


# ---------------------------------------------------------------------------------------------------------------
def main():
    global SEED
    n_seeds = int(sys.argv[sys.argv.index("--seeds") + 1]) if "--seeds" in sys.argv else 20
    fails = 0
    print(f"\nEvery scenario is replayed with {n_seeds} different detector-noise seeds.")
    print("\nTRUE accidents - should raise exactly 1 alert")
    for name, make, cond in TRUE_CASES:
        ok_n, example = 0, ""
        for SEED in range(n_seeds):
            alerts, notes = run(make(), cond)
            ok_n += len(alerts) == 1
            if alerts and not example:
                conf, key, _box, impact, info = alerts[0]
                example = f"e.g. conf {conf:.2f}; " + "; ".join(info["reasons"][2:4])
        fails += ok_n < n_seeds
        print(f"  {'PASS' if ok_n == n_seeds else 'FAIL'}  {name:62s} {ok_n:3d}/{n_seeds}  {example}")

    print("\nFALSE alarms - should raise 0 alerts")
    for name, make, cond in FALSE_CASES:
        quiet, rejected = 0, 0
        for SEED in range(n_seeds):
            alerts, notes = run(make(), cond)
            quiet += len(alerts) == 0
            rejected += sum(1 for n in notes if n.startswith("[rejected]"))
        need_rej = "[exercises verification]" in name
        ok = quiet == n_seeds and (not need_rej or rejected > 0)
        fails += not ok
        print(f"  {'PASS' if ok else 'FAIL'}  {name:62s} {quiet:3d}/{n_seeds} quiet   (candidates rejected by verification: {rejected})")
    SEED = 0

    print("\nAccident type + medical priority (1 IMMEDIATE, 2 URGENT, 3 CHECK)")
    rider, rolled = run(t_rider_swallowed())[0][0][4], run(t_rolled_over())[0][0][4]
    for name, got, want in [
            ("rider crash is typed 'collision' with an unprotected road user", (rider["kind"], rider["vru"]), ("collision", True)),
            ("rollover is typed 'rollover or wreck'", (rolled["kind"], rolled["vru"]), ("rollover or wreck", False)),
            ("rider involved, minor impact -> IMMEDIATE", ns["triage"]("collision", True, 1)[0], 1),
            ("rollover, minor impact -> IMMEDIATE", ns["triage"]("rollover or wreck", False, 1)[0], 1),
            ("two cars, severe impact -> IMMEDIATE", ns["triage"]("collision", False, 3)[0], 1),
            ("two cars, moderate impact -> URGENT", ns["triage"]("collision", False, 2)[0], 2),
            ("two cars, minor impact -> CHECK", ns["triage"]("collision", False, 1)[0], 3)]:
        fails += got != want
        print(f"  {'PASS' if got == want else 'FAIL'}  {name:62s} {'' if got == want else f'got {got}'}")

    print("\nCamera with many false alarms: motion alerts need the crash-scene model to agree (camera_profiles.json)")
    strict, crash = {"corroborate": True}, t_stop_dead()
    for name, got, want in [
            ("collision, crash-scene model sees nothing there -> no alert", len(run((crash, lambda k: []), None, strict)[0]), 0),
            ("collision, the model sees a crash at the spot -> 1 alert",
             len(run((crash, lambda k: [dmg(320, 100, 180, 60, 0.8)] if k >= 26 else []), None, strict)[0]), 1),
            ("collision, the model sees a crash elsewhere -> no alert",
             len(run((crash, lambda k: [dmg(900, 400, 100, 60, 0.8)] if k >= 26 else []), None, strict)[0]), 0),
            ("camera without a profile: the collision alerts as before", len(run((crash, lambda k: []))[0]), 1),
            ("'crash scene' alerts are not held", len(run(t_wall_crash(), None, strict)[0]), 1)]:
        fails += got != want
        print(f"  {'PASS' if got == want else 'FAIL'}  {name:62s} {'' if got == want else f'got {got}'}")

    print("\nPedestrians (camera setting on; off by default)")
    for name, make, want, prof in [
            ("car hits a person, stops; the person lies there -> 1 alert", p_hit_stop, 1, PEDS),
            ("car hits a person and drives on (thrown, then down) -> 1 alert", p_hit_run, 1, PEDS),
            ("car brakes hard for a person who walks on -> no alert", p_brake_for_walker, 0, PEDS),
            ("car passes in front of a person further back -> no alert", p_passes_in_front, 0, PEDS),
            ("jeepney stops, a person steps in -> no alert", p_boards_jeepney, 0, PEDS),
            ("car passes a person sitting on the kerb -> no alert", p_sitting_kerb, 0, PEDS),
            ("motorcycle rider is not taken for a pedestrian -> no alert", p_rider, 0, PEDS),
            ("pedestrian setting off: the same hit is not watched -> no alert", p_hit_stop, 0, None)]:
        got = []
        for seed in range(10):
            globals()["SEED"] = seed
            alerts = run(make(), None, prof)[0]
            got.append(sum(1 for a in alerts if a[4]["kind"] == "collision with a pedestrian"))
        globals()["SEED"] = 0
        ok = all(g == want for g in got)
        fails += not ok
        print(f"  {'PASS' if ok else 'FAIL'}  {name:62s} {'' if ok else f'got {got} over 10 noise seeds'}")
    hit = run(p_hit_stop(), None, PEDS)[0]
    tri = ns["triage"](hit[0][4]["kind"], hit[0][4]["vru"], 1)[0] if hit else None
    fails += tri != 1
    print(f"  {'PASS' if tri == 1 else 'FAIL'}  {'pedestrian hit, minor impact -> IMMEDIATE':62s} {'' if tri == 1 else f'got {tri}'}")

    print("\nCamera login never reaches the incident log or a file name")
    import re
    exec(SRC[SRC.index("def clean_source"):SRC.index("def save_incident")], dict(ns, re=re), ns)
    for src, want in [("rtsp://user:p@ss@10.0.0.5:554/stream", "rtsp://10.0.0.5:554/stream"),
                      ("rtsp://user:pass@10.0.0.5:554", "rtsp://10.0.0.5:554"), ("clips/crash.mp4", "clips/crash.mp4"), (0, "0")]:
        got = ns["clean_source"](src)
        fails += got != want
        print(f"  {'PASS' if got == want else 'FAIL'}  {str(src):62s} {'' if got == want else f'got {got}'}")

    print("\nScene monitor (night / blur / camera shake)")
    for name, ok, detail in scene_checks():
        if ok is None:
            print(f"  SKIP  {name}: {detail}")
            continue
        fails += not ok
        print(f"  {'PASS' if ok else 'FAIL'}  {name:62s} {detail if not ok else ''}")

    print("\n" + ("ALL CHECKS PASSED" if not fails else f"{fails} CHECK(S) FAILED"))
    print("Reminder: this tests the logic on synthetic tracks. Measure real accuracy on real clips.")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
