"""Read the playback buffer as G.EXE does. See docs/re/formats/j.md."""
import struct

BLOCK = 4012


def decode(raw):
    if len(raw) not in (4 * BLOCK, 4 * 12012):
        raise ValueError("unexpected .J file size")
    count = struct.unpack_from("<H", raw, 4010)[0] + 1
    if count > 4:
        raise ValueError("too many players")
    players = []
    for index in range(count):
        offset = index * BLOCK
        ticks, events = struct.unpack_from("<HH", raw, offset)
        hammer = struct.unpack_from("<H", raw, offset + 4008)[0]
        if not 0 < events <= 1000 or hammer >= 37:
            raise ValueError("invalid .J header")
        runs = list(struct.iter_unpack("<HH", raw[offset + 8:offset + 8 + events * 4]))
        if any(duration == 0 for duration, _ in runs) or sum(n for n, _ in runs) != ticks:
            raise ValueError("invalid .J duration")
        players.append({"hammer": hammer, "runs": runs})
    return players
