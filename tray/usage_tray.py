#!/usr/bin/env python3
"""Panel indicator (StatusNotifierItem, shows in the COSMIC status area) for Claude usage.

Shows the 5h session limit and the weekly limit as two panel icons (label + colored number).
Plans without a 5h window (e.g. Ultra) report no session limit: only the weekly
row is drawn. Reads GET /latest from the receiver.

Config: ~/.config/claude-usage-tray.json  {"url": "http://host:8787", "token": "...", "source": "claudehost"}
Needs: python3-gi, gir1.2-ayatanaappindicator3-0.1, python3-cairo.
"""
import json, os, sys, time, urllib.request
import cairo

SIZE = 64
CACHE = os.path.expanduser("~/.cache/claude-usage-tray")
CONF = os.path.expanduser("~/.config/claude-usage-tray.json")
POLL_S = 60


def color(p):
    return (0.85, 0.25, 0.25) if p >= 90 else (0.95, 0.65, 0.2) if p >= 70 else (0.3, 0.75, 0.45)


def render(label, pct, path):
    """Square icon (the panel forces square): small label on top, big number below."""
    s = cairo.ImageSurface(cairo.FORMAT_ARGB32, SIZE, SIZE)
    c = cairo.Context(s)
    c.select_font_face("DejaVu Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
    col = color(pct) if pct is not None else (0.7, 0.7, 0.7)
    for text, size, base, rgb in ((label, 25, 24, (1, 1, 1)),
                                  ("?" if pct is None else str(round(pct)), 44, 62, col)):
        c.set_font_size(size)
        e = c.text_extents(text)
        if e.width > SIZE - 2:  # three digits: shrink to fit
            c.set_font_size(size * (SIZE - 2) / e.width)
            e = c.text_extents(text)
        c.set_source_rgb(*rgb)
        c.move_to((SIZE - e.width) / 2 - e.x_bearing, base)
        c.show_text(text)
    s.write_to_png(path)


def fetch(conf):
    req = urllib.request.Request(
        f"{conf['url']}/latest?source={conf.get('source', 'claudehost')}",
        headers={"X-Auth-Token": conf["token"]})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.load(r)


def describe(label, e, window_ms, now_ms):
    if not e:
        return f"{label}: n/a"
    out = f"{label}: {e['percent']:.0f}%"
    reset = e.get("resetsAt")
    if reset:
        left = reset - now_ms
        out += f", reset in {max(left, 0) // 3600000}h {max(left, 0) // 60000 % 60}m"
        elapsed = now_ms - (reset - window_ms)
        if elapsed >= 60000 and e["percent"] > 0:
            rate = e["percent"] / elapsed  # ponytail: avg since window start, no slope
            hit = (100 - e["percent"]) / rate
            out += f", limit in ~{int(hit // 3600000)}h {int(hit // 60000 % 60)}m" if hit < left else f", ~{e['percent'] + rate * left:.0f}% at reset"
    return out


def main():
    import gi
    gi.require_version("Gtk", "3.0")
    gi.require_version("AyatanaAppIndicator3", "0.1")
    from gi.repository import Gtk, GLib, AyatanaAppIndicator3 as AI

    conf = json.load(open(CONF))
    os.makedirs(CACHE, exist_ok=True)
    # one indicator per limit: a square panel icon has no room for two numbers
    inds = {}
    for key in ("session", "weekly"):
        ind = AI.Indicator.new(f"claude-usage-{key}", "dialog-information", AI.IndicatorCategory.APPLICATION_STATUS)
        menu = Gtk.Menu()
        items = [Gtk.MenuItem(label="…") for _ in range(3)]
        for it in items:
            it.set_sensitive(False)
            menu.append(it)
        quit_ = Gtk.MenuItem(label="Quit")
        quit_.connect("activate", Gtk.main_quit)
        menu.append(quit_)
        menu.show_all()
        ind.set_menu(menu)
        inds[key] = (ind, items)
    labels = {"session": "5h", "weekly": "Wo"}
    n = [0]

    def update():
        now = int(time.time() * 1000)
        try:
            s = fetch(conf)
            stale = now - s.get("ts", 0) > 30 * 60000
            data = {k: s.get(k) for k in inds}
            lines = [describe("5h", data["session"], 5 * 3600000, now) if data["session"] else "5h: no window on this plan",
                     describe("Week", data["weekly"], 7 * 86400000, now),
                     "stale data" if stale else "ok"]
        except Exception as e:  # network/auth: keep running, show it
            stale, data, lines = True, {"session": {"percent": 0}, "weekly": {"percent": 0}}, [f"error: {e}", "", ""]
        n[0] ^= 1  # alternate file name so the panel reloads the icon
        for key, (ind, items) in inds.items():
            e = data[key]
            if not e:  # plan without this limit (e.g. no 5h window): hide its icon
                ind.set_status(AI.IndicatorStatus.PASSIVE)
                continue
            path = f"{CACHE}/{key}{n[0]}.png"
            render(labels[key], None if stale else e["percent"], path)
            ind.set_icon_theme_path(CACHE)
            ind.set_icon_full(path, "usage")
            ind.set_status(AI.IndicatorStatus.ACTIVE)
            for it, l in zip(items, lines):
                it.set_label(l)
        return True

    update()
    GLib.timeout_add_seconds(POLL_S, update)
    Gtk.main()


if __name__ == "__main__":
    if len(sys.argv) > 2 and sys.argv[1] == "render":  # tray/usage_tray.py render out.png
        render("5h", 32, sys.argv[2])
    else:
        main()
