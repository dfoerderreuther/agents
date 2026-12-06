"""Auto layout for a project's board.

Layered layout (left to right along the trigger flow): longest-path layers with cycles broken,
barycenter ordering to reduce crossings, rows aligned with their predecessors so chains read
as straight lines. Groups are fixed (position, size, members): only nodes outside groups move,
and none is placed on a group. Unconnected nodes go in a grid below.
"""

from collections import defaultdict

AGENT = (236, 118)  # default sizes when the board hasn't measured a node
TRIGGER = (190, 78)
COL_GAP = 80
ROW_GAP = 36
COMPONENT_GAP = 90
ORIGIN = (60, 60)
GRID_COLS = 4
COLLAPSED = (240, 76)  # a collapsed group on the board (matches the web board)
COLLAPSED_DESC = (240, 112)  # ... with a description
CLEAR = 24  # free space kept around groups and between nodes


def _layers(ids: list[str], edges: list[tuple[str, str]]) -> dict[str, int]:
    """Longest-path layer per node; back edges (cycles) are ignored."""
    out = defaultdict(list)
    for a, b in edges:
        out[a].append(b)
    state: dict[str, int] = {}  # 1 = on stack, 2 = done
    forward: list[tuple[str, str]] = []

    def dfs(start: str) -> None:
        stack = [(start, iter(out[start]))]
        state[start] = 1
        while stack:
            node, it = stack[-1]
            nxt = next(it, None)
            if nxt is None:
                state[node] = 2
                stack.pop()
            elif state.get(nxt) == 1:
                continue  # back edge: cycle
            else:
                forward.append((node, nxt))
                if nxt not in state:
                    state[nxt] = 1
                    stack.append((nxt, iter(out[nxt])))

    indeg = defaultdict(int)
    for _, b in edges:
        indeg[b] += 1
    for i in sorted(ids, key=lambda i: indeg[i]):  # sources first, so cycles break at sensible places
        if i not in state:
            dfs(i)
    layer = {i: 0 for i in ids}
    for _ in range(len(ids)):
        changed = False
        for a, b in forward:
            if layer[a] + 1 > layer[b]:
                layer[b] = layer[a] + 1
                changed = True
        if not changed:
            break
    return layer


def _components(ids: list[str], edges: list[tuple[str, str]]) -> list[list[str]]:
    parent = {i: i for i in ids}

    def find(x: str) -> str:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b in edges:
        parent[find(a)] = find(b)
    groups: dict[str, list[str]] = defaultdict(list)
    for i in ids:  # keeps the input order inside each component
        groups[find(i)].append(i)
    return list(groups.values())


def _layered(ids: list[str], edges: list[tuple[str, str]], size: dict[str, tuple[float, float]]) -> dict[str, tuple[float, float]]:
    """Positions (top-left, relative to 0,0) for one connected component."""
    layer = _layers(ids, edges)
    n_layers = max(layer.values()) + 1
    cols: list[list[str]] = [[] for _ in range(n_layers)]
    for i in ids:
        cols[layer[i]].append(i)
    preds, succs = defaultdict(list), defaultdict(list)
    for a, b in edges:
        if layer[a] < layer[b]:
            preds[b].append(a)
            succs[a].append(b)

    # order within columns: barycenter sweeps, down and up
    def sweep(cols_order, neighbours):
        for c in cols_order:
            pos = {}
            for k, col in enumerate(cols):
                for r, i in enumerate(col):
                    pos[i] = r
            def key(i):
                ns = [pos[n] for n in neighbours[i]]
                return sum(ns) / len(ns) if ns else pos[i]
            cols[c].sort(key=key)

    for _ in range(4):
        sweep(range(1, n_layers), preds)
        sweep(range(n_layers - 2, -1, -1), succs)

    # x: column by column, widest node sets the column width
    xs, x = [], 0.0
    for col in cols:
        xs.append(x)
        x += max(size[i][0] for i in col) + COL_GAP

    # y: align with predecessors' centres, then push apart to remove overlaps
    y: dict[str, float] = {}
    for c, col in enumerate(cols):
        want = {}
        for i in col:
            ps = [y[p] + size[p][1] / 2 for p in preds[i] if p in y]
            want[i] = (sum(ps) / len(ps) - size[i][1] / 2) if ps else None
        cursor = 0.0
        for i in col:
            top = want[i] if want[i] is not None else cursor
            top = max(top, cursor)
            y[i] = top
            cursor = top + size[i][1] + ROW_GAP
    # a node without predecessors (e.g. the first agent) sits level with its successors' centre
    for c in range(n_layers - 2, -1, -1):
        cursor = 0.0
        for i in cols[c]:
            ss = [y[s] + size[s][1] / 2 for s in succs[i]]
            if not preds[i] and ss:
                y[i] = max(cursor, sum(ss) / len(ss) - size[i][1] / 2)
            y[i] = max(y[i], cursor)
            cursor = y[i] + size[i][1] + ROW_GAP
    top = min(y.values())
    return {i: (xs[layer[i]], y[i] - top) for i in ids}


def _bbox(pos: dict[str, tuple[float, float]], size: dict[str, tuple[float, float]]) -> tuple[float, float]:
    if not pos:
        return 0.0, 0.0
    return (max(pos[i][0] + size[i][0] for i in pos), max(pos[i][1] + size[i][1] for i in pos))


def arrange(ids: list[str], edges: list[tuple[str, str]], size: dict[str, tuple[float, float]]) -> dict[str, tuple[float, float]]:
    """Connected components stacked top to bottom (largest first), loose nodes in a grid below."""
    edges = [(a, b) for a, b in edges if a in size and b in size and a != b]
    comps = _components(ids, edges)
    linked = sorted([c for c in comps if len(c) > 1], key=len, reverse=True)
    loose = [c[0] for c in comps if len(c) == 1]
    pos: dict[str, tuple[float, float]] = {}
    y = 0.0
    for comp in linked:
        cset = set(comp)
        local = _layered(comp, [(a, b) for a, b in edges if a in cset], size)
        for i, (px, py) in local.items():
            pos[i] = (px, py + y)
        y += _bbox(local, size)[1] + COMPONENT_GAP
    if loose:
        cw = max(size[i][0] for i in loose) + COL_GAP
        row_y, row_h = y, 0.0
        for k, i in enumerate(loose):
            if k and k % GRID_COLS == 0:
                row_y += row_h + ROW_GAP
                row_h = 0.0
            pos[i] = ((k % GRID_COLS) * cw, row_y)
            row_h = max(row_h, size[i][1])
    return pos


def _place_clear(pos: dict[str, tuple[float, float]], size: dict[str, tuple[float, float]],
                 fixed: list[tuple[float, float, float, float]]) -> dict[str, tuple[float, float]]:
    """Move nodes down until none overlaps a fixed rectangle (x, y, w, h) or another node.
    Nodes keep their column (x); order is left to right, top to bottom."""
    placed = list(fixed)
    out: dict[str, tuple[float, float]] = {}
    for i in sorted(pos, key=lambda i: (pos[i][0], pos[i][1])):
        x, y = pos[i]
        w, h = size[i]
        moved = True
        while moved:
            moved = False
            for ox, oy, ow, oh in placed:
                if x < ox + ow + CLEAR and ox < x + w + CLEAR and y < oy + oh + CLEAR and oy < y + h + CLEAR:
                    y = oy + oh + ROW_GAP
                    moved = True
        out[i] = (round(x), round(y))
        placed.append((x, y, w, h))
    return out


def layout(nodes: list[dict], groups: list[dict], sizes: dict[str, tuple[float, float]] | None = None) -> dict:
    """nodes: {id, kind, group_id, source_id, target_ids}; groups: {id, x, y, width, height, collapsed}.
    Groups are left as they are (position, size and their members): only nodes outside groups are
    arranged, along the triggers, and kept clear of every group. Returns {node id: (x, y)}."""
    sizes = sizes or {}
    gids = {g["id"] for g in groups}
    size = {n["id"]: tuple(sizes.get(n["id"]) or (TRIGGER if n["kind"] == "trigger" else AGENT)) for n in nodes}
    edges: list[tuple[str, str]] = []
    for n in nodes:
        if n["kind"] == "trigger":
            if n.get("source_id") in size:
                edges.append((n["source_id"], n["id"]))
            edges += [(n["id"], t) for t in n.get("target_ids") or [] if t in size]
    member = {n["id"]: n["group_id"] for n in nodes if n.get("group_id") in gids}

    # groups take part in the ordering as blocks of their real size (so flows into and out of a group
    # keep their direction), but only the loose nodes' positions are used
    block_size = dict(size)
    rects = []
    for g in groups:
        if g.get("collapsed"):  # left collapsed and where it is, like every group
            w, h = COLLAPSED_DESC if g.get("description") else COLLAPSED
        else:
            w, h = g.get("width") or 0, g.get("height") or 0
        block_size[g["id"]] = (w, h)
        rects.append((g.get("x") or 0, g.get("y") or 0, w, h))

    def block(i: str) -> str:
        return member.get(i, i)

    loose = [n["id"] for n in nodes if n["id"] not in member]
    top_ids = loose + [g["id"] for g in groups]
    top_edges = list(dict.fromkeys((block(a), block(b)) for a, b in edges if block(a) != block(b)))
    top = arrange(top_ids, top_edges, block_size)
    # line the layout up with the group most connected to the rest, so the flow leads into and out of
    # it where it really is; without groups, start top left
    dx, dy = ORIGIN
    linked = [g for g in groups if any(g["id"] in e for e in top_edges)]
    if linked:
        anchor = max(linked, key=lambda g: sum(g["id"] in e for e in top_edges))
        dx = (anchor.get("x") or 0) - top[anchor["id"]][0]
        dy = (anchor.get("y") or 0) - top[anchor["id"]][1]
    want = {i: (top[i][0] + dx, top[i][1] + dy) for i in loose}
    return _place_clear(want, size, rects)
