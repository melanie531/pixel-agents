#!/usr/bin/env python3
"""Generate a well-designed office layout for Pixel Agents."""
import json, time, random, os

random.seed(42)

VOID, FLOOR, WALL = 0, 1, 2
COLS, ROWS = 28, 17

# --- Tile grid ---
tiles = [FLOOR] * (COLS * ROWS)

# Top wall (row 0)
for c in range(COLS):
    tiles[0 * COLS + c] = WALL

# Left wall column
for r in range(ROWS):
    tiles[r * COLS + 0] = WALL

# Right wall column
for r in range(ROWS):
    tiles[r * COLS + (COLS - 1)] = WALL

# --- Floor colors (warm wood tone) ---
tile_colors = []
for r in range(ROWS):
    for c in range(COLS):
        idx = r * COLS + c
        if tiles[idx] == FLOOR:
            # Warm oak floor - pattern 2 with slight variation
            pat = 2 if (r + c) % 3 != 0 else 3
            tile_colors.append({
                "pattern": pat,
                "h": 30,   # warm wood hue
                "s": 45,
                "b": 10 + ((r * 7 + c * 3) % 8),  # subtle variation
                "c": 5,
                "colorize": True
            })
        elif tiles[idx] == WALL:
            # Gray-blue wall
            tile_colors.append({
                "pattern": 0,
                "h": 220,
                "s": 15,
                "b": -10,
                "c": 0,
                "colorize": True
            })
        else:
            tile_colors.append(None)

uid_counter = [0]
def uid():
    uid_counter[0] += 1
    return f"f-layout-{uid_counter[0]:04d}"

furniture = []
def place(asset_type, col, row, color=None):
    item = {"uid": uid(), "type": asset_type, "col": col, "row": row}
    if color:
        item["color"] = color
    furniture.append(item)

# ========================================
# WALL DECORATIONS (placed on wall row 0)
# ========================================

# Windows across the top wall
place("ASSET_64", 3, 0)     # Double white window
place("ASSET_65", 7, 0)     # Double white window 2
place("ASSET_64", 12, 0)    # Double white window
place("ASSET_65", 17, 0)    # Double white window 2
place("ASSET_64", 22, 0)    # Double white window

# Clock
place("ASSET_84", 10, 0)    # Wall clock

# Paintings between windows
place("ASSET_103", 6, 0)    # Small painting
place("ASSET_106", 15, 0)   # Framed text
place("ASSET_104", 21, 0)   # Small painting 2

# Charts
place("ASSET_118", 25, 0)   # Small chart

# ========================================
# TOP-LEFT: SERVER / STORAGE CORNER
# ========================================

# Bookshelves along left wall (they'll be at col 1, against the wall)
place("ASSET_24", 1, 1)     # Full white bookshelf
place("ASSET_18", 1, 3)     # Full wooden bookshelf

# Servers
place("ASSET_123", 3, 1)    # Server
place("ASSET_123", 4, 1)    # Server
place("ASSET_126", 5, 1)    # Printer

# ========================================
# WORK AREA 1 (left side, rows 1-6)
# ========================================

# Workstation 1: desk + chair + laptop (col 7-9)
place("ASSET_4", 7, 1)           # Wooden counter (3x2, desk)
place("ASSET_35", 8, 3)          # Rotating chair front
place("ASSET_107", 7, 1)         # Laptop front off (on desk surface)
place("ASSET_78", 9, 1)          # Monitor front off (on desk surface)

# Workstation 2: desk + chair + laptop (col 11-13)
place("ASSET_4", 11, 1)          # Wooden counter
place("ASSET_35", 12, 3)         # Rotating chair front
place("ASSET_107", 11, 1)        # Laptop
place("ASSET_78", 13, 1)         # Monitor

# Workstation 3: desk + chair + laptop (col 15-17)
place("ASSET_NEW_107", 15, 1)    # Plain wooden table
place("ASSET_35", 16, 3)         # Rotating chair front
place("ASSET_107", 15, 1)        # Laptop
place("ASSET_78", 17, 1)         # Monitor

# ========================================
# WORK AREA 2 (right side, rows 1-6)
# ========================================

# Workstation 4
place("ASSET_NEW_107", 19, 1)    # Plain wooden table
place("ASSET_35", 20, 3)         # Rotating chair front
place("ASSET_107", 19, 1)        # Laptop
place("ASSET_78", 21, 1)         # Monitor

# Workstation 5
place("ASSET_4", 23, 1)          # Wooden counter
place("ASSET_35", 24, 3)         # Rotating chair front
place("ASSET_107", 23, 1)        # Laptop
place("ASSET_78", 25, 1)         # Monitor

# Storage on right wall
place("ASSET_29", 25, 5)         # Full white bookshelf 2

# ========================================
# MIDDLE DIVIDER (row 5-6) - plants & decor
# ========================================

place("ASSET_132", 3, 5)         # Small plant
place("ASSET_142", 7, 5)         # Plant 2
place("ASSET_143", 14, 5)        # Plant 3
place("ASSET_133_0_0", 20, 5)    # White plant
place("ASSET_140", 24, 5)        # White plant 2

# Bins
place("ASSET_44", 6, 6)          # Trash bin
place("ASSET_44", 18, 6)         # Trash bin

# ========================================
# BREAK ROOM (bottom-left, rows 7-15)
# ========================================

# Coffee corner (left)
place("ASSET_55", 1, 7)          # Coffee machine
place("ASSET_42", 2, 7)          # Water cooler
place("ASSET_15", 1, 9)          # Small plastic counter (as kitchen counter)
place("ASSET_151", 1, 9)         # Microwave (on counter surface)
place("ASSET_41_0_1", 4, 7)      # Fridge

# Vending machine
place("ASSET_40", 1, 11)         # Vending machine

# Break room seating - coffee table with couches
place("ASSET_NEW_112", 6, 9)     # Large coffee table
place("ASSET_NEW_108", 6, 11)    # Large cushioned chair front (couch)
place("ASSET_NEW_109", 6, 8)     # Large cushioned chair back
place("ASSET_NEW_111", 5, 9)     # Large cushioned chair left
place("ASSET_NEW_110", 8, 9)     # Large cushioned chair right

# Coffee mugs on table
place("ASSET_51", 6, 9)          # Coffee mug
place("ASSET_51", 7, 9)          # Coffee mug

# Mat under seating
place("ASSET_148", 6, 12)        # Chess board mat

# Extra plants in break area
place("ASSET_132", 1, 13)        # Plant
place("ASSET_143", 9, 13)        # Plant

# ========================================
# MEETING ROOM (bottom-right, rows 7-15)
# ========================================

# Large meeting table (2x4)
place("ASSET_27_A", 17, 8)       # Large wood table
place("ASSET_27_A", 19, 8)       # Large wood table (extending)

# Chairs around meeting table
place("ASSET_34", 16, 9)         # Cushioned chair left
place("ASSET_34", 16, 10)        # Cushioned chair left
place("ASSET_33", 21, 9)         # Cushioned chair right
place("ASSET_33", 21, 10)        # Cushioned chair right
place("ASSET_38", 17, 8)         # Cushioned chair back (head of table)
place("ASSET_38", 19, 8)         # Cushioned chair back
place("ASSET_32", 17, 12)        # Cushioned chair front
place("ASSET_32", 19, 12)        # Cushioned chair front

# Chalkboard on meeting area wall (if we add a wall segment, or just place freely)
# Books & papers on table
place("ASSET_71", 18, 9)         # Blue book (on table surface)

# Whiteboard area (right wall)
place("ASSET_122", 25, 7)        # Wall chalkboard

# ========================================
# EXTRA WORKSTATIONS (middle rows)
# ========================================

# Workstation 6 - isolated hot desk
place("ASSET_NEW_106", 11, 7)    # Wooden table
place("ASSET_35", 12, 9)         # Rotating chair

place("ASSET_107", 11, 7)        # Laptop on desk

# ========================================
# DECORATIVE TOUCHES
# ========================================

# Plants along bottom area
place("ASSET_141", 25, 13)       # White plant 3
place("ASSET_132", 13, 13)       # Plant

# Red book on one of the top desks
place("ASSET_72", 10, 1)         # Red book on desk surface

# Mats
place("ASSET_145", 11, 14)       # Square mat at entrance area
place("ASSET_150", 15, 14)       # Circles mat

# Crates in storage corner
place("ASSET_127", 4, 3)         # Single crate
place("ASSET_135", 5, 3)         # Small crates

# ========================================
# OUTPUT
# ========================================

layout = {
    "version": 1,
    "cols": COLS,
    "rows": ROWS,
    "tiles": tiles,
    "tileColors": tile_colors,
    "furniture": furniture
}

# Write to both locations
out_paths = [
    os.path.expanduser("~/.pixel-agents/layout.json"),
    os.path.join(os.path.dirname(__file__), "..", "webview-ui", "public", "assets", "default-layout.json"),
]

for p in out_paths:
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w") as f:
        json.dump(layout, f, indent=2)
    print(f"Written to {p}")

print(f"\nLayout: {COLS}x{ROWS}, {len(furniture)} furniture items")
print(f"Categories: {len(set(f['type'] for f in furniture))} unique asset types")
