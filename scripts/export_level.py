"""
Convert original Trash It levels into the web client's level format.

Reads the game's own level files (see docs/re/INDEX.md) and writes,
per level:

  client/public/sprites/levels/<name>/shapes.png    all block artwork, packed
  client/public/sprites/levels/<name>/shapes.json   Phaser atlas for it
  client/public/sprites/levels/<name>/background.png the .SCN backdrop (texture 1)
  client/public/sprites/levels/<name>/floor.png      the .SCN ground (texture 0)
  client/public/levels/level_<name>.json             geometry for GameScene

and the play order in `shared/levels.json`, which both the client and the
server read. The level files are served, not bundled: a game loads only
the level it plays.

    python3 scripts/export_level.py            # the default batch
    python3 scripts/export_level.py 0A 0D 2H   # specific levels
    python3 scripts/export_level.py --all      # every shipped level
    python3 scripts/export_level.py --bonus    # the story's twelve bonus screens

Faithful parts: every object's position, size and artwork, the wall behind
them, and each block's hit points and mass — `.OBT` fields 0 and 6, both
now decoded (see scripts/formats/ccs.py for what the game does with
them).
"""
import json
import os
import struct
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "scripts", "formats"))

import level as level_fmt
import pal
import ob
import scn
import recording
import _png

ORIG = os.path.join(REPO, "Trash-it-original")
LEVELS = os.path.join(ORIG, "LEVELS")
SPR = os.path.join(ORIG, "SPR")
OUT_SPRITES = os.path.join(REPO, "client", "public", "sprites", "levels")
OUT_LEVELS = os.path.join(REPO, "client", "public", "levels")
SHARED_ORDER = os.path.join(REPO, "shared", "levels.json")

# Room above the tallest structure so a player can stand on the roof — the
# original's own coordinates start the top band at y=8.
HEADROOM = 64
#: How far the street runs past each side edge of the map. G.EXE sets its
#: ends at load, (-256) & ~7 and (width + 0x107) & ~7 (VA 0x2cf19), and
#: stands a PANEL.SPR post on each (VA 0x2f623).
STREET = 256
#: Every class whose template spawns a TIMMY.SPR.
TIMMY_CLASS = 14
KING_TIMMY_CLASS = 17
SPIKE_CLASS = 32
BOMB_CLASS = 45
BONUS_CLASS = 33
DISPENSER_CLASS = 8
PANEL_CLASS = 46
RULES_CLASS = 16
#: Class 15 places a stick of dynamite.
DYNAMITE_CLASS = 15
#: Class 6 places a cannon (VA 0x5f69a), class 7 a cannonball (VA 0x20b58).
CANNON_CLASS = 6
BALL_CLASS = 7
#: Class 22 places a sucker — the spring that throws what lands on it.
SUCKER_CLASS = 22
#: Classes 18-21 place player 0-3's timmy bin (TIMBIN.SPR, VA 0x2f72c).
BIN_CLASSES = (18, 19, 20, 21)
#: Class 27 places a teleporter pad (TELLY.SPR).
TELLY_CLASS = 27
UFO_CLASS = 31
SEESAW_CLASS = 0
WEIGHT_CLASS = 1
#: The forklift, the crawler and the rocket's nine pieces (classes 43 → 35
#: are pieces 0 → 8): docs/re/objects/forklift.md, crawler.md.
FORKLIFT_CLASS = 23
CRAWLER_CLASS = 44
ROCKET_BIT_CLASSES = range(35, 44)
#: The red, green and blue buttons (.OB classes 28-30, docs/re/objects/buttons.md):
#: class -> (colour, the option bit that reveals a hidden one, and the bit it
#: sets by its word 7 — 1, 2 or 4 — as the three constructor heads pick them).
BUTTON_CLASSES = {
    28: ("red", 0x100, {1: 0x400, 2: 0x1000, 4: 0x800}),
    29: ("green", 0x400, {1: 0x200, 2: 0x1000, 4: 0x800}),
    30: ("blue", 0x200, {1: 0x800, 2: 0x1000}),
}
MIN_OBJECTS = 10
PAD = 1  # transparent gutter between packed shapes

# The batch exported when no level is named: a spread of the game's
# levels, small and sprawling, low and tall. It is not the play order —
# play_order() is.
DEFAULT_BATCH = ["0C", "0D", "2H", "0B", "0A", "0H", "0J", "0K", "0S",
                 "1A", "3I", "4A"]


def pack(sizes, max_width=1024):
    """Shelf-pack (name, w, h) boxes. -> (positions, atlas_w, atlas_h)"""
    boxes = sorted(sizes, key=lambda b: -b[2])
    pos = {}
    x = y = shelf_h = 0
    width = 0
    for name, w, h in boxes:
        if x + w + PAD > max_width:
            x = 0
            y += shelf_h + PAD
            shelf_h = 0
        pos[name] = (x, y)
        x += w + PAD
        shelf_h = max(shelf_h, h)
        width = max(width, x)
    return pos, width, y + shelf_h


def build_atlas(shapes, palette, out_dir, image_name="shapes.png", data_name="shapes.json"):
    """shapes: {name: (width, height, bitmap)} -> writes png + Phaser atlas."""
    pos, aw, ah = pack([(n, s[0], s[1]) for n, s in shapes.items()])
    pixels = [(0, 0, 0, 0)] * (aw * ah)
    frames = {}
    for name, (w, h, bitmap) in shapes.items():
        ox, oy = pos[name]
        bw, bh, img = bitmap
        for y in range(h):
            for x in range(w):
                v = img[y][x] if y < bh and x < bw else None
                if v is None:
                    continue
                pixels[(oy + y) * aw + ox + x] = palette[v] + (255,)
        frames[name] = {
            "frame": {"x": ox, "y": oy, "w": w, "h": h},
            "sourceSize": {"w": w, "h": h},
            "spriteSourceSize": {"x": 0, "y": 0, "w": w, "h": h},
        }
    _png.write_rgba(os.path.join(out_dir, image_name), aw, ah, pixels)
    atlas = {"frames": frames,
             "meta": {"image": image_name, "size": {"w": aw, "h": ah},
                      "scale": "1"}}
    with open(os.path.join(out_dir, data_name), "w") as fh:
        json.dump(atlas, fh)
    return aw, ah


# ── UFO control (.OB class 31, VA 0x13079 → 0x1315c) ───────────────────────
# A preset row, then each field of the record that is set overrides one
# value through its own table — all read from G.EXE. See "The UFO" in
# docs/re/objects/ufo.md.
_UFO_TABLES = None


def _ufo_tables():
    global _UFO_TABLES
    if _UFO_TABLES is None:
        from le_loader import LE
        le = LE(os.path.join(ORIG, "G.EXE"))

        def words(va, n):
            return list(struct.unpack("<%dh" % n, le.va_read(va, 2 * n)))
        _UFO_TABLES = {
            "presets": [words(0x93b58 + 16 * i, 8) for i in range(8)],
            "max": words(0x93ae0, 16), "land": words(0x93b08, 8),
            "respawn": words(0x93b18, 8), "drop": words(0x93b28, 8),
            "abduct": words(0x93b38, 8), "zap": words(0x93b48, 8),
        }
    return _UFO_TABLES


def _lowest_bit(v):
    """VA 0x1cff9: the index of the lowest set bit — the editor's radio
    buttons store a one-bit mask; 0 (no choice) reads as index 0."""
    v &= 0xffff
    return (v & -v).bit_length() - 1 if v else 0


def ufo_params(payload):
    """The values the game leaves in 0xcd518-0xcd528 and 0x287c5a, in ticks."""
    t = _ufo_tables()
    w = struct.unpack_from("<23h", payload, 0)
    start, respawn, most, mix, land, drop, abduct, zap = \
        t["presets"][_lowest_bit(w[7])]                     # +0x0e
    i = _lowest_bit(w[9])                                   # +0x12
    if i:
        respawn = t["respawn"][i]
    if t["max"][_lowest_bit(w[11])]:                        # +0x16
        most = t["max"][_lowest_bit(w[11])]
    if _lowest_bit(w[13]):                                  # +0x1a
        mix = _lowest_bit(w[13])
    def pick(table, word, default):                        # +0x1e … +0x2a
        i = _lowest_bit(word)
        return t[table][i] if i else default
    land = pick("land", w[15], land)
    drop = pick("drop", w[17], drop)
    abduct = pick("abduct", w[19], abduct)
    zap = pick("zap", w[21], zap)
    if w[22]:                                               # +0x2c
        start = w[22]
    return {"start": start, "respawn": respawn, "max": most, "mix": mix,
            "land": land, "drop": drop, "abduct": abduct, "zap": zap}


#: The bonus screens: number 12 (C) and 13 (D, a world's exit) of the
#: first six worlds — one object on a 288 x 160 screen, round which G.EXE
#: builds a round of its own (VA 0x10c1f; docs/re/levels/bonus-round.md).
BONUS_WORLDS = "JHCSLI"
#: G.EXE's table of them, a pointer per world to two 16-byte rows (C, D).
BONUS_TABLE = 0x93594
#: G.EXE's sprite file table (load_spr, VA 0x6a380): 102-byte records.
SPRITE_NAMES = 0x9984c


def is_bonus(name):
    return len(name) == 2 and name[0] in "CD" and name[1] in BONUS_WORLDS


def bonus_round(name, out_dir, prefix):
    """
    The row of table 0x93594 for a bonus screen, and its object's sheet as
    one atlas: frames 0-3 the object wearing down, 4-5 two parts that fly
    off at the last, 6-7 a segment of the meter full and empty, 8 on the
    pieces it bursts into.
    """
    from disasm import Code
    import spr
    code = Code(os.path.join(ORIG, "G.EXE"))
    world = BONUS_WORLDS.index(name[1])
    row = code.read(code.u32(BONUS_TABLE + 4 * world) + 16 * "CD".index(name[0]), 16)
    hp, count, _sound, pieces, sheet_id = struct.unpack_from("<I4h", row, 0)
    sheet = code.read(SPRITE_NAMES + 102 * sheet_id, 16).split(b"\0")[0].decode()
    stem = os.path.splitext(sheet)[0]
    frames = spr.load(os.path.join(SPR, sheet))
    palette = pal.decode(os.path.join(SPR, stem + ".PAL"))
    shapes = {}
    for i, f in enumerate(frames):
        w, h, img = spr.frame_bitmap(f, transparent=None)
        shapes[str(i)] = (w, h, (w, h, img))
    build_atlas(shapes, palette, out_dir, image_name="bonus.png", data_name="bonus.json")
    return {
        "sheet": stem,
        "atlas": {"image": "%s/bonus.png" % prefix, "data": "%s/bonus.json" % prefix},
        # each frame's draw offset from the object's point (its feet)
        "origins": [[f["ox"], f["oy"]] for f in frames],
        "hp": hp,          # the force one notch takes (0xcd4e8)
        "count": count,    # notches, and the meter's segments (0xcd50c)
        "pieces": pieces,  # frames 8 .. pieces + 7 burst out (0xcd4fe)
    }


def export(name):
    palette = pal.merge(pal.decode(os.path.join(LEVELS, name + ".PAL")),
                        pal.decode(os.path.join(SPR, "JACKS.PAL")))
    lv = level_fmt.load(LEVELS, name)

    out_dir = os.path.join(OUT_SPRITES, name)
    os.makedirs(out_dir, exist_ok=True)
    prefix = "sprites/levels/%s" % name

    # The backdrop (see docs/re/formats/scn.md): texture 1 stands upright
    # behind the level from the horizon up, texture 0 is the ground below
    # it. `.SDE` word 3 says whether texture 1 carries on to the top; if
    # not, the rest is filled with the colour of its top-left pixel
    # (VA 0x1c895, 0x6d2ab).
    background = floor = backdrop = None
    scn_path = os.path.join(SPR, name + ".SCN")
    if os.path.exists(scn_path):
        tex = scn.textures(scn_path)
        for i, fname in ((1, "background.png"), (0, "floor.png")):
            w, h, pixels = tex[i]
            _png.write_rgb(os.path.join(out_dir, fname),
                           w, h, [palette[v] for v in pixels])
        background = "%s/background.png" % prefix
        floor = "%s/floor.png" % prefix
        with open(os.path.join(LEVELS, name + ".SDE"), "rb") as fh:
            sde = struct.unpack_from("<8i", fh.read(0x20))
        r, g, b = palette[tex[1][2][0]]
        backdrop = {
            "distance": sde[0], "scale": sde[1], "shift": sde[2],
            "toTop": bool(sde[3]), "scrollX": sde[4], "scrollY": sde[5],
            "fill": (r << 16) | (g << 8) | b,
        }

    # one atlas frame per (shape, size) actually used
    shapes, sizes = {}, {}
    for o in lv["objects"]:
        key = "%d_%dx%d" % (o["shape"], o["w"], o["h"])
        if key not in shapes:
            shapes[key] = (o["w"], o["h"], o["bitmap"])
            sizes[key] = {"width": o["w"], "height": o["h"]}
    aw, ah = build_atlas(shapes, palette, out_dir)

    # Hit points are the original's own, from `.OBT` field 0 — which the
    # notes used to call a graphic id. 0xffff and 0xfffe mean the block
    # cannot be broken at all; those are the scenery and the structure.
    def hit_points(o):
        if o["gid"] in (0xffff, 0xfffe):
            return None
        return o["gid"] or 1

    destructibles = [{
        "id": "o%d" % i,
        "x": o["x"], "y": o["y"] + HEADROOM,
        "width": o["w"], "height": o["h"],
        "hp": hit_points(o) or 0,
        "solid": hit_points(o) is None,
        "shape": "%d_%dx%d" % (o["shape"], o["w"], o["h"]),
        "type": o["type"],
        # `.OBT` field 6: what the block weighs. A collapsing structure's
        # impact force is the mass of the whole pile times its speed.
        "mass": o["param"] or 1,
        # `.COL` word 0: how Jack collides with it — 0 not at all, 1 solid,
        # 2 a platform from above, 4 a ladder, 5 a ladder's top (level.py).
        "col": o["col"],
        # `.COL` word 1: its material, 0-9 — the sound of a blow on it and
        # of a landing (docs/re/levels/col.md).
        "mat": o["material"],
        # `.COL` word 2: a marker for the gits walking over it — 1 turns
        # them left, 2 right (VA 0x2fbfd; docs/re/objects/gits.md "The gits").
        **({"marker": o["marker"]} if o["marker"] else {}),
    } for i, o in enumerate(lv["objects"])]

    # Start positions and the bell come from the level's own `.OB` — the
    # spawn stream the game interprets at startup (scripts/formats/ob.py).
    # They used to be invented here, which put the bell on whichever roof
    # happened to be highest and stood the players in a neat row.
    placed = ob.parse(open(os.path.join(LEVELS, name + ".OB"), "rb").read())

    # Many authored positions are off the map — 75 of 255 starts and 17
    # of 135 bells, always in x. They are on the street: the floor is the
    # level's bottom edge at any x (VA 0x609bc), and it runs STREET past
    # either side. Players walk in from it, and some bells stand on it.
    def clamp_x(x, width=8):
        return max(-STREET, min(x, lv["width"] + STREET - width))

    found = ob.spawns(placed)
    if found:
        spawn_pts = [{"x": clamp_x(x), "y": y + HEADROOM}
                     for _i, (x, y) in sorted(found.items())]
        # Most levels name only player 1's start. The original leaves the
        # others wherever they were; here they would land on top of each
        # other, so fan them out along the ground instead.
        while len(spawn_pts) < 4:
            last = spawn_pts[-1]
            spawn_pts.append({"x": clamp_x(last["x"] + 24), "y": last["y"]})
    else:
        ground = min(o["y"] for o in lv["objects"]
                     if o["y"] > lv["height"] * 0.7) + HEADROOM
        left = min(o["x"] for o in lv["objects"])
        spawn_pts = [{"x": left + 40 + i * 60, "y": ground} for i in range(4)]

    # Flags. Classes 2-5, player 1-4's (ob_flag_common, VA 0x1f499): where a
    # Jack flies back to after being flattened, stored at (x, y - 10).
    # 103 levels place only player 1's and 12 only the first two; the
    # original then leaves the others wherever the last level put them, so
    # here they fan out from the last one like the starts above.
    # See "Flattened, and home to the flag" in docs/re/jack/falling-block.md.
    placed_flags = {cid - 2: (x, y - 10 + HEADROOM)
                    for cid, _off, payload in placed if 2 <= cid <= 5
                    for x, y in [struct.unpack_from("<hh", payload, 0)]}
    flags = []
    for i in range(4):
        if i in placed_flags:
            fx, fy = placed_flags[i]
        elif flags:
            fx, fy = flags[-1]["x"] + 24, flags[-1]["y"]
        else:
            fx, fy = spawn_pts[0]["x"], spawn_pts[0]["y"] - 10
        flags.append({"x": clamp_x(fx), "y": fy})

    # Timmies. Class 14 a timmy, 17 a king timmy (VA 0x2fd06, 0x2fd42):
    # x, y, the word at +0xe its mode — 1 locked to the block under it
    # until that dies, 2 free from the start — and at +0x14 its flags
    # (bit 1: it heeds the conditional markers). About 1450 records, the
    # most common thing in the game. See "The gits" in docs/re/objects/gits.md.
    timmies = [{"x": x, "y": y + HEADROOM, "king": cid == KING_TIMMY_CLASS,
                "locked": w[7] == 1, "flags": w[10]}
               for cid, _off, payload in placed
               if cid in (TIMMY_CLASS, KING_TIMMY_CLASS)
               for w in [struct.unpack_from("<11h", payload, 0)]
               for x, y in [(w[0], w[1])]
               if 0 <= x <= lv["width"] and 0 <= y <= lv["height"]]

    # Spike gits. Class 32 (VA 0x1327e) — not a timmy: x, y, the word at
    # +0x12 bit 0 a free walker, bit 1 locked to a block, and the lowest bit
    # set in the word at +0xe how often it bristles (`period`, an index into
    # the masks at 0x93af8: 0 never, 1 every 1024 ticks, 2 512, 3 64). The
    # rules record caps how many there may be (+0x3e).
    spikes = [{"x": w[0], "y": w[1] + HEADROOM, "locked": not w[9] & 1,
               "period": _lowest_bit(w[7])}
              for cid, _off, payload in placed if cid == SPIKE_CLASS
              for w in [struct.unpack_from("<10h", payload, 0)]
              if 0 <= w[0] <= lv["width"] and 0 <= w[1] <= lv["height"]]
    rules = next((payload for cid, _off, payload in placed
                  if cid == RULES_CLASS and len(payload) >= 0x40), None)
    spike_max = struct.unpack_from("<h", rules, 0x3e)[0] if rules else 0
    spikes = spikes[:max(0, spike_max)]

    # Bomb gits. Class 45 (VA 0x134af): x, y, and the word at +0xe bit 0 a
    # free walker, bit 1 locked to a block. Capped by the rules at +0x3c.
    bombs = [{"x": w[0], "y": w[1] + HEADROOM, "locked": not w[7] & 1}
             for cid, _off, payload in placed if cid == BOMB_CLASS
             for w in [struct.unpack_from("<8h", payload, 0)]
             if 0 <= w[0] <= lv["width"] and 0 <= w[1] <= lv["height"]]
    bomb_max = struct.unpack_from("<h", rules, 0x3c)[0] if rules else 0
    bombs = bombs[:max(0, bomb_max)]
    # The blast's force is the rules' word at +0x44 shifted by the one at
    # +0x46 (VA 0x1ae49, used at 0x32aec) — 30000 << 3 in the bomb levels.
    bomb_force = 0
    if rules and len(rules) >= 0x48:
        base, shift = struct.unpack_from("<hh", rules, 0x44)
        bomb_force = base << (shift & 31)
    # What a Tommy striking a block hits it with (the routine at VA 0x31d4b):
    # the rules' word at +0x40 (+0x42 for the rest, 0 in every level).
    # Non-zero in eleven levels. docs/re/objects/gits.md "Markers".
    tommy_strike = 0
    if rules and len(rules) >= 0x42:
        tommy_strike = struct.unpack_from("<H", rules, 0x40)[0]

    # Bonus gits. Class 33 (VA 0x1b4cf): the word at +0xe 1 walking, 2 a
    # shell locked in the block under it; the lowest bit of +0x12 its prize
    # (0 a clock, 1 timmies, 2 a super hoover, 3 a bubble), +0x14 how many
    # timmies. docs/re/objects/bonuses.md "Bonuses, the dispenser and the panel".
    bonuses = [{"x": w[0], "y": w[1] + HEADROOM, "locked": w[7] == 2,
                "prize": _lowest_bit(w[9]), "count": w[10]}
               for cid, _off, payload in placed if cid == BONUS_CLASS
               for w in [struct.unpack_from("<11h", payload, 0)]
               if 0 <= w[0] <= lv["width"] and 0 <= w[1] <= lv["height"]]

    # Dispensers. Class 8 (VA 0x5f1ab): +0x1c balls a go, +0x1e goes (0 for
    # ever), +0x20 ticks between balls.
    dispensers = [{"x": w[0], "y": w[1] + HEADROOM, "balls": w[14], "goes": w[15],
                   "gap": w[16]}
                  for cid, _off, payload in placed if cid == DISPENSER_CLASS
                  for w in [struct.unpack_from("<18h", payload, 0)]
                  # three stand out on the street, past the map's edge
                  if -STREET <= w[0] <= lv["width"] + STREET
                  and 0 <= w[1] <= lv["height"]]

    # The secret panel. Class 46 (VA 0x1b5ba): +0xe 2 locked in a block.
    panels = [{"x": w[0], "y": w[1] + HEADROOM, "locked": w[7] == 2}
              for cid, _off, payload in placed if cid == PANEL_CLASS
              for w in [struct.unpack_from("<8h", payload, 0)]
              if 0 <= w[0] <= lv["width"] and 0 <= w[1] <= lv["height"]]

    # Dynamite. Class 15, drawn at the record's position plus the offset
    # its constructor applies (VA 0x1d2d5). The word at +14 picks which of
    # two sticks it is: 1 is lit by a hammer blow (template 0x98c84), 2 by
    # Jack touching it (template 0x98ca0, outcome 5 of his event list).
    dynamite = [{"x": x + 10, "y": y + 20 + HEADROOM,
                 "lit_by": ("touch" if struct.unpack_from("<h", payload, 14)[0] == 2
                            else "hammer")}
                for cid, _off, payload in placed if cid == DYNAMITE_CLASS
                for x, y in [struct.unpack_from("<hh", payload, 0)]
                if 0 <= x <= lv["width"] and 0 <= y <= lv["height"]]

    # Cannons. Class 6: the record's x, y is the wheel's (VA 0x5f6c1), the
    # word at +14 which way it faces (1 left, 2 right — VA 0x5f802) and the
    # word at +18 what it stands on: 2 wheels, which roll when pushed, or
    # 1 a fixed carriage (VA 0x5f82b). They are dropped in mid-air and
    # settle on whatever is under them.
    cannons = [{"x": x, "y": y + HEADROOM,
                "facing": "left" if struct.unpack_from("<h", payload, 14)[0] == 1 else "right",
                "wheels": bool(struct.unpack_from("<h", payload, 18)[0] & 2)}
               for cid, _off, payload in placed if cid == CANNON_CLASS
               for x, y in [struct.unpack_from("<hh", payload, 0)]
               if 0 <= x <= lv["width"] and 0 <= y <= lv["height"]]

    # Cannonballs. Class 7: x, y as given, and the word at +14 picks the
    # ball — 2 the big one, which weighs 50000 to the small one's 5.
    balls = [{"x": x, "y": y + HEADROOM,
              "big": struct.unpack_from("<h", payload, 14)[0] == 2}
             for cid, _off, payload in placed if cid == BALL_CLASS
             for x, y in [struct.unpack_from("<hh", payload, 0)]
             if 0 <= x <= lv["width"] and 0 <= y <= lv["height"]]

    # Suckers. Class 22: x, y as given (VA 0x18fdd).
    suckers = [{"x": x, "y": y + HEADROOM}
               for cid, _off, payload in placed if cid == SUCKER_CLASS
               for x, y in [struct.unpack_from("<hh", payload, 0)]
               if 0 <= x <= lv["width"] and 0 <= y <= lv["height"]]

    # Teleporters. Class 27: x, y; at +14 bit 0 keeps it on for good, at
    # +16 its own number (under 8) and at +18 the number of the pad it
    # sends to (VA 0x347c1).
    tellies = [{"x": x, "y": y + HEADROOM, "id": w[8], "target": w[9],
                "alwaysOn": bool(w[7] & 1)}
               for cid, _off, payload in placed if cid == TELLY_CLASS
               for w in [struct.unpack_from("<10h", payload, 0)]
               for x, y in [(w[0], w[1])]
               if 0 <= x <= lv["width"] and 0 <= y <= lv["height"]]

    # Seesaws. Class 0, 20 bytes: x, y — the seesaw stands 26 below it —
    # the word at +0xe 1 for the left end down (frame 0), and at +0x12 1
    # for the CSAW look, else BCSAW (VA 0x1eb0d).
    seesaws = [{"x": w[0], "y": w[1] + 0x1a + HEADROOM,
                "tilt": 0 if w[7] == 1 else 1, "big": w[9] != 1}
               for cid, _off, payload in placed if cid == SEESAW_CLASS
               for w in [struct.unpack_from("<10h", payload, 0)]
               if 0 <= w[0] <= lv["width"] and 0 <= w[1] <= lv["height"]]

    # The 20-ton weights. Class 1: x, y as given (VA 0x1e6c3).
    weights = [{"x": x, "y": y + HEADROOM}
               for cid, _off, payload in placed if cid == WEIGHT_CLASS
               for x, y in [struct.unpack_from("<hh", payload, 0)]
               if 0 <= x <= lv["width"] and 0 <= y <= lv["height"]]

    # Buttons. Classes 28-30, 20 bytes (button_create, VA 0x1722b): x, y —
    # its foot — the word 7 what it sets and the word 9 1 for one hidden
    # until its colour's bit is in the options (button_hidden, VA 0x17350).
    buttons = [{"x": w[0], "y": w[1] + HEADROOM, "colour": colour,
                "sets": sets.get(w[7], 0), "hidden": w[9] == 1,
                **({"revealedBy": reveal} if w[9] == 1 else {})}
               for cid, _off, payload in placed if cid in BUTTON_CLASSES
               for colour, reveal, sets in [BUTTON_CLASSES[cid]]
               for w in [struct.unpack_from("<10h", payload, 0)]
               if 0 <= w[0] <= lv["width"] and 0 <= w[1] <= lv["height"]]
    # The rocket levels (0L 2D 5L 9L TL). The crawler (class 44, VA
    # 0x111fb) locks to the block under its record — at block + (64, 31),
    # its home — and its pad stands 256 px right of that; the word 7's
    # lowest set bit is how many pieces are stacked before the start.
    # Pieces: x, y and their index (VA 0x1195e). Forklifts: x, y (0x1bbc3).
    crawler = None
    for cid, _off, payload in placed:
        if cid != CRAWLER_CLASS:
            continue
        w = struct.unpack_from("<8h", payload, 0)
        lock = next((o for o in lv["objects"] if o["x"] <= w[0] < o["x"] + o["w"]
                     and o["y"] <= w[1] < o["y"] + o["h"]), None)
        if lock:
            crawler = {"x": lock["x"] + 64, "y": lock["y"] + 31 + HEADROOM,
                       "stacked": _lowest_bit(w[7])}
    rocket_bits = sorted(({"x": x, "y": y + HEADROOM, "index": 43 - cid}
                          for cid, _off, payload in placed if cid in ROCKET_BIT_CLASSES
                          for x, y in [struct.unpack_from("<hh", payload, 0)]),
                         key=lambda b: b["index"]) if crawler else []
    forklifts = [{"x": x, "y": y + HEADROOM}
                 for cid, _off, payload in placed if cid == FORKLIFT_CLASS
                 for x, y in [struct.unpack_from("<hh", payload, 0)]]

    # What option 0x1000 sets off, by the rules record's +0x26 (VA 0x1ae49):
    # 2 the 1D sequence (0x204be), 4 the demolition (0x1b0f6).
    big_event = {2: "dragon", 4: "demolition"}.get(
        struct.unpack_from("<h", rules, 0x26)[0] if rules else 0)

    # The UFO. The record's x, y go unused: each starts 100 px above a
    # random Jack (VA 0x13634). One record per level sets them all up.
    ufo = next((ufo_params(payload) for cid, _off, payload in placed
                if cid == UFO_CLASS), None)

    # Timmy bins (classes 18-21, VA 0x2f72c): stood at x + 17, y + 16,
    # each its player's. The rules record's +0x3a is how many timmies must
    # go into them before a subtype-2 bell lets go (VA 0x1ae49, 0x2f7ea).
    # Only 8K has one. See docs/re/objects/timmy-bin.md.
    bins = [{"x": clamp_x(x + 17), "y": y + 16 + HEADROOM, "player": cid - BIN_CLASSES[0]}
            for cid, _off, payload in placed if cid in BIN_CLASSES
            for x, y in [struct.unpack_from("<hh", payload, 0)]]
    bin_count = struct.unpack_from("<h", rules, 0x3a)[0] if rules else 0

    rung = ob.bells(placed)
    if rung:
        bx, by, subtype = rung[0]
        bell = {"x": clamp_x(bx), "y": by + HEADROOM}
        # Subtype 2: hidden until the bins have taken their count — or a
        # crawling kind is gone, which the clone does not have yet, so it
        # holds the bell back only where there are bins (VA 0x33fdd).
        if subtype == 2 and bins and bin_count > 0:
            bell["bins"] = bin_count
        # Subtype 8: hidden until this share of the level's objects is
        # destroyed — every `.WAM` object counts (VA 0x340af, 0x68724).
        trash = ob.bell_trash_percent(placed)
        if trash is not None:
            bell["trash"] = trash
    else:
        top = min(o["y"] for o in lv["objects"]) + HEADROOM
        tower = [o for o in lv["objects"] if o["y"] + HEADROOM == top]
        bell = {"x": (min(o["x"] for o in tower)
                      + max(o["x"] + o["w"] for o in tower)) // 2, "y": top}

    data = {
        "id": "level_%s" % name,
        "source": "LEVELS/%s" % name,
        "widthTiles": lv["tiles_w"], "heightTiles": lv["tiles_h"] + HEADROOM // 8,
        "tileSize": 8,
        # The level's own clock (rules record +0x38, m:ss), 20:00 when it
        # has none (ob.time_limit).
        "timeLimit": ob.time_limit(placed),
        "background": background,
        "floor": floor,
        "backdrop": backdrop,
        "shapeAtlas": {"image": "%s/shapes.png" % prefix,
                       "data": "%s/shapes.json" % prefix},
        "shapes": sizes,
        "spawnPoints": spawn_pts,
        "flags": flags,
        "timmies": timmies,
        "spikes": spikes,
        "bombs": bombs,
        "bombForce": bomb_force,
        **({"tommyStrike": tommy_strike} if tommy_strike else {}),
        "bonuses": bonuses,
        "dispensers": dispensers,
        "panels": panels,
        "dynamite": dynamite,
        "cannons": cannons,
        "balls": balls,
        "suckers": suckers,
        "tellies": tellies,
        "ufo": ufo,
        "seesaws": seesaws,
        "weights": weights,
        "bins": bins,
        # The bottom edge of a level is solid ground in the original. It is
        # not made of objects — in 0B all 179 are destructible and nothing
        # sits under the start at all — but every level's authored start is
        # a few pixels above the bottom edge (3 to 33 across the archive),
        # which only works if Jack is standing on it. Without this the
        # players simply fall out of the level.
        #
        # It reaches past both side edges, as far as the street goes.
        "ground": {"x": -STREET,
                   "y": (lv["tiles_h"] + HEADROOM // 8) * 8,
                   "width": lv["width"] + STREET * 2,
                   "height": 32},
        "platforms": [],
        "destructibles": destructibles,
        "bell": bell,
    }
    # What the level allows with the hammer and the hoover, bits 0x01-0x20
    # of its option word (ob.hand_options, VA 0x1ae49); left out when none.
    # Only four levels have buttons (1D 2T 4T BA); the rest leave both out.
    if buttons:
        data["buttons"] = buttons
    if crawler:
        data["crawler"] = crawler
        data["rocketBits"] = rocket_bits
        # its subtype-2 bell waits for option 0x800, which the last piece
        # stacked sets (crane_arm_tick, VA 0x116c9)
        if data["bell"] and rung and rung[0][2] == 2:
            data["bell"]["rocket"] = True
    if forklifts:
        data["forklifts"] = forklifts
    if big_event:
        data["bigEvent"] = big_event
    hand = ob.hand_options(placed)
    if hand:
        data["handOptions"] = hand
    if is_bonus(name):
        # no bell: the round is won by wearing the object down; it stands
        # mid-screen on the floor (level_half_width, level_bottom)
        data["bell"] = None
        x, y = lv["width"] // 2, (lv["tiles_h"] + HEADROOM // 8) * 8
        data["bonusRound"] = {
            "x": x, "y": y,
            # where a blow reaches it (VA 0x110b7): 80 px either side, from
            # 128 above the floor down to the game's y 128 — 0xcd500 is 0
            # in a fresh G.EXE, and G.EXE starts afresh for every level
            "box": {"left": x - 0x50, "right": x + 0x50,
                    "top": y - 0x80, "bottom": 0x80 + HEADROOM},
            **bonus_round(name, out_dir, prefix)}
    demo_path = os.path.join(LEVELS, name + ".J")
    if os.path.isfile(demo_path):
        with open(demo_path, "rb") as fh:
            data["demo"] = recording.decode(fh.read())
    with open(os.path.join(OUT_LEVELS, "level_%s.json" % name), "w") as fh:
        json.dump(data, fh, separators=(",", ":"))
        fh.write("\n")

    atlas_kb = os.path.getsize(os.path.join(out_dir, "shapes.png")) // 1024
    print("  %-4s %5dx%-5d %4d objects, %3d shapes, atlas %dx%d (%d KB)"
          % (name, lv["width"], lv["height"] + HEADROOM, len(destructibles),
             len(shapes), aw, ah, atlas_kb))
    return "level_%s" % name


#: Level name -> number and section, as G.EXE builds it (VA 0x10a46):
#: name = NUMBERS[number] + SECTIONS[section]. Sections 9-17 repeat 0-8.
NUMBERS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
SECTIONS = "JHCSLIATMJHCSLIATMBKDX"


def play_order(ids):
    """Sort level ids the way the original plays them: section by section
    in the order the game numbers them (J, H, C, S, L, I, A, T, M, B, K, D),
    and within a section by number — so the first level is 0J, the one a
    new game's TRASHIT.DAT starts from. Ids that are not original levels
    go last, as they came."""
    def key(i, lid):
        name = lid[len("level_"):] if lid.startswith("level_") else lid
        if len(name) == 2 and name[0] in NUMBERS and name[1] in SECTIONS:
            return (0, SECTIONS.index(name[1]), NUMBERS.index(name[0]), i)
        return (1, 0, 0, i)
    return [lid for _, lid in sorted((key(i, lid), lid)
                                     for i, lid in enumerate(ids))]


def write_index(ids, bonus=(), demos=()):
    """Write the play order.

    The order lives in shared/ because both sides need it: the client to
    know what comes next, the server to decide what to start.
    """
    with open(SHARED_ORDER, "w") as fh:
        # the bonus screens are played off the story's map only
        index = {"order": ids, "bonus": list(bonus)}
        if demos:
            index["demos"] = list(demos)
        json.dump(index, fh, indent=1)
        fh.write("\n")


def main(argv):
    if argv and argv[0] == "--all":
        # The T* and U* files are the worlds' side levels — numbers 29
        # and 30 on the F.EXE maps, the only story levels with a `.J`:
        # G.EXE plays them back from it as a show that cannot be won
        # (docs/re/front/side-levels.md).
        every = sorted({os.path.splitext(f)[0] for f in os.listdir(LEVELS)
                        if f.upper().endswith(".WAM")})
        # Twelve more (CC, CH, … DS) hold a single object on a 288x160
        # screen: the maps' bonus screens (numbers 12 and 13), which
        # G.EXE builds a round of its own around (VA 0x10c1f).
        def playable(n):
            wam = open(os.path.join(LEVELS, n + ".WAM"), "rb").read()
            return struct.unpack_from("<H", wam, 4)[0] >= MIN_OBJECTS
        names = [n for n in every if playable(n) and
                 (n[0] not in "TU" or os.path.isfile(os.path.join(LEVELS, n + ".J")))]
    elif argv and argv[0] == "--bonus":
        names = [c + w for w in BONUS_WORLDS for c in "CD"]
    else:
        names = argv or DEFAULT_BATCH

    os.makedirs(OUT_SPRITES, exist_ok=True)
    os.makedirs(OUT_LEVELS, exist_ok=True)
    print("exporting %d level(s):" % len(names))
    ids = []
    for n in names:
        try:
            ids.append(export(n))
        except Exception as exc:                      # noqa: BLE001
            print("  %-4s SKIPPED: %s" % (n, exc))

    # keep any level exported in an earlier run
    for f in sorted(os.listdir(OUT_LEVELS)):
        if f.startswith("level_") and f.endswith(".json"):
            lid = f[:-5]
            if lid not in ids:
                ids.append(lid)
    ids = list(dict.fromkeys(ids))
    bonus = sorted(i for i in ids if is_bonus(i[len("level_"):]))
    demos = []
    for lid in ids:
        with open(os.path.join(OUT_LEVELS, lid + ".json")) as fh:
            if json.load(fh).get("demo"):
                demos.append(lid)
    seen = play_order([i for i in ids if i not in bonus and not i.startswith(("level_T", "level_U"))])
    write_index(seen, bonus, sorted(demos))
    print("%d levels in the play order -> %s" % (len(seen), SHARED_ORDER))


if __name__ == "__main__":
    main(sys.argv[1:])
