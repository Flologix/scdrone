"""Top-down X-frame quadcopter, drawn from geometry so it scales.

pixels(w, h) returns a grid of (colour, solid) per pixel, or None for empty.
solid marks what the plain-text banner keeps: rotor rims, blades, arms and
hull, with the heading chevron left as a cut-out.
"""
import math

DISC = (0x0D, 0x2C, 0x2D)
RIM = (0x6F, 0xEE, 0xDA)
BLADE = (0xD2, 0xFF, 0xF6)
ARM = (0x1C, 0xA9, 0xAE)
HULL_TOP, HULL_BOTTOM = (0x4F, 0xF0, 0xD8), (0x14, 0x97, 0xA6)
ORANGE = (0xFF, 0x8A, 0x3A)

# Blade angle per rotor, so the four props look caught mid-spin.
BLADES = [25, 115, 160, 70]


def mix(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def pixels(w, h):
    cx, cy = (w - 1) / 2, (h - 1) / 2
    r = min(w, h) * 0.17  # rotor radius
    ox, oy = cx - r - 0.2, cy - r - 0.2  # rotors tucked into the corners
    rotors = [(cx - ox, cy - oy), (cx + ox, cy - oy), (cx - ox, cy + oy), (cx + ox, cy + oy)]
    hull = r * 1.15  # hull half-size
    arm_w = max(0.75, r * 0.24)

    grid = [[None] * w for _ in range(h)]
    for y in range(h):
        for x in range(w):
            px = None
            # Hull: an octagon with an orange heading chevron.
            dx, dy = abs(x - cx), y - cy
            if dx <= hull * 0.8 and abs(dy) <= hull and dx + abs(dy) <= hull * 1.25:
                t = (dy + hull) / (2 * hull)
                px = (mix(HULL_TOP, HULL_BOTTOM, t), True)
                cdy = dy + hull * 0.25  # chevron tip sits above centre
                if -hull * 0.45 <= cdy <= hull * 0.25 and abs(dx - (cdy + hull * 0.45)) < 0.75:
                    px = (ORANGE, False)
            else:
                for i, (rx, ry) in enumerate(rotors):
                    d = math.hypot(x - rx, y - ry)
                    if d > r + 0.5:
                        continue
                    a = math.radians(BLADES[i])
                    bx, by = math.cos(a) * (r - 0.6), math.sin(a) * (r - 0.6)
                    if d < 0.8:
                        px = (BLADE, True)
                    elif d >= r - 0.6:
                        px = (RIM, True)
                    elif seg_dist(x, y, rx - bx, ry - by, rx + bx, ry + by) < 0.6:
                        px = (BLADE, True)
                    else:
                        px = (DISC, False)
                    break
                else:
                    if any(seg_dist(x, y, cx, cy, rx, ry) < arm_w for rx, ry in rotors):
                        px = (ARM, True)
            grid[y][x] = px
    return grid


if __name__ == "__main__":
    import sys
    w, h = (int(a) for a in sys.argv[1:3])
    g = pixels(w, h)
    for y in range(0, h, 2):
        row = ""
        for x in range(w):
            top = g[y][x] and g[y][x][1]
            bot = y + 1 < h and g[y + 1][x] and g[y + 1][x][1]
            row += {(0, 0): " ", (1, 0): "▀", (0, 1): "▄", (1, 1): "█"}[(bool(top), bool(bot))]
        print(row.rstrip())
