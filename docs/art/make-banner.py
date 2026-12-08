#!/usr/bin/env python3
"""Builds the scdrone terminal banners.

The quadcopter is a top-down X-frame: four spinning rotor discs, X arms and a
hull with an orange heading chevron. The full banner draws it from geometry
(drone.py); the compact one uses a hand-drawn 14x12 sprite. Letters are a 6px
pixel font. Everything is folded into half blocks, two pixels per cell.

Writes, next to this script:
  banner.txt / banner.ans                  full banner
  banner-compact.txt / banner-compact.ans  6-row banner for the launcher
.txt is plain text (no colour), .ans has 24-bit ANSI colour.
"""
from pathlib import Path

import drone

OUT = Path(__file__).resolve().parent

FONT = {
    "S": [".####", "#....", ".###.", "....#", "....#", "####."],
    "C": [".####", "#....", "#....", "#....", "#....", ".####"],
    "D": ["###..", "#..#.", "#...#", "#...#", "#..#.", "###.."],
    "R": ["####.", "#...#", "####.", "#.#..", "#..#.", "#...#"],
    "O": [".###.", "#...#", "#...#", "#...#", "#...#", ".###."],
    "N": ["#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#"],
    "E": ["#####", "#....", "####.", "#....", "#....", "#####"],
    ".": ["..", "..", "..", "..", "oo", "oo"],
}

# Compact drone. R rim, B blade, d disc, A arm, H hull, O heading light.
ROTOR_L = [".RRR.", "RBddR", "RdBdR", "RddBR", ".RRR."]
ROTOR_R = [r[::-1] for r in ROTOR_L]
MIDDLE = ["....", "....", "....", "A..A", ".HH.", "HOOH", "HHHH", ".HH.", "A..A", "....", "....", "...."]
GAP = ["....."] * 2
SMALL = [l + m + r for l, m, r in zip(ROTOR_L + GAP + ROTOR_R, MIDDLE, ROTOR_R + GAP + ROTOR_L)]

WHITE = (0xEA, 0xF6, 0xF3)
GREY = (0x7E, 0x8C, 0x8A)
BADGE = (0x3F, 0xD8, 0xC0)


class Line:
    """A row of cells, each with its colour glyph, colours and plain glyph."""

    def __init__(self):
        self.cells = []

    def add(self, text, fg=None, bg=None, plain=None):
        for i, c in enumerate(text):
            self.cells.append((c, fg, bg, plain[i] if plain else c))
        return self

    def shift(self, n):
        out = Line().add(" " * n)
        out.cells += self.cells
        return out

    def __len__(self):
        return len(self.cells)

    def plain(self):
        return "".join(p for _, _, _, p in self.cells).rstrip()

    def ansi(self):
        cells = self.cells
        while cells and cells[-1][0] == " " and cells[-1][2] is None:
            cells = cells[:-1]
        out, state = [], (None, None)
        for c, fg, bg, _ in cells:
            if c == " " and bg is None:
                fg = state[0]  # spaces don't need a colour change
            if (fg, bg) != state:
                codes = ["0"]
                if fg:
                    codes.append("38;2;%d;%d;%d" % fg)
                if bg:
                    codes.append("48;2;%d;%d;%d" % bg)
                out.append("\033[%sm" % ";".join(codes))
                state = (fg, bg)
            out.append(c)
        if state != (None, None):
            out.append("\033[0m")
        return "".join(out)


HALF = {(0, 0): " ", (1, 0): "▀", (0, 1): "▄", (1, 1): "█"}


def fold(grid):
    """Lines from a grid of (colour, solid) pixels, two pixel rows per line."""
    if len(grid) % 2:
        grid = grid + [[None] * len(grid[0])]
    lines = []
    for y in range(0, len(grid), 2):
        line = Line()
        for top, bottom in zip(grid[y], grid[y + 1]):
            tc, bc = top and top[0], bottom and bottom[0]
            plain = HALF[(bool(top and top[1]), bool(bottom and bottom[1]))]
            if tc and bc and tc != bc:
                line.add("▀", tc, bc, plain)
            else:
                line.add(HALF[(bool(tc), bool(bc))], tc or bc, None, plain)
        lines.append(line)
    return lines


def small_drone():
    def hull(y):
        return drone.mix(drone.HULL_TOP, drone.HULL_BOTTOM, (y - 4) / 3)

    legend = {
        "R": lambda y: (drone.RIM, True),
        "B": lambda y: (drone.BLADE, True),
        "d": lambda y: (drone.DISC, False),
        "A": lambda y: (drone.ARM, True),
        "H": lambda y: (hull(y), True),
        "O": lambda y: (drone.ORANGE, False),
    }
    return fold([[legend[c](y) if c in legend else None for c in row] for y, row in enumerate(SMALL)])


def wordmark(gap):
    """SCDRONE. in the pixel font, white with an orange full stop."""
    letters = "SCDRONE."
    rows = [[] for _ in range(6)]
    for i, ch in enumerate(letters):
        nxt = letters[i + 1:i + 2]
        spacing = 0 if not nxt else 1 if nxt == "." else gap
        for r in range(6):
            rows[r] += [{"#": (WHITE, True), "o": (drone.ORANGE, True)}.get(c) for c in FONT[ch][r]]
            rows[r] += [None] * spacing
    return fold(rows)


def dotted(parts, colour):
    line = Line()
    for i, part in enumerate(parts):
        if i:
            line.add(" · ", drone.ORANGE)
        line.add(part, colour)
    return line


TAGLINE = Line().add("Fleet command for drones", WHITE)
STACK = dotted(["MCP server", "RTS map", "ArduPilot"], GREY)
BADGES = dotted(["SAFETY ENVELOPE", "ONE AGENT PER DRONE", "PILOT TAKEOVER"], BADGE)


def full():
    blocks = [fold(drone.pixels(32, 30)), [Line()], wordmark(gap=2), [Line()],
              [TAGLINE], [STACK], [Line()], [BADGES]]
    width = max(len(l) for b in blocks for l in b) + 4
    return [l.shift((width - len(l)) // 2) for b in blocks for l in b]


def compact():
    right = wordmark(gap=1) + [Line(), TAGLINE, STACK]
    lines = []
    for d, r in zip(small_drone(), right):
        line = d.shift(1)
        line.cells += Line().add("   ").cells + r.cells
        lines.append(line)
    return lines


def write(name, lines):
    (OUT / f"{name}.txt").write_text("\n".join(l.plain() for l in lines) + "\n")
    (OUT / f"{name}.ans").write_text("\n".join(l.ansi() for l in lines) + "\n")


write("banner", full())
write("banner-compact", compact())
