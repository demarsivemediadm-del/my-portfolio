#!/usr/bin/env python3
"""Demarsive Media 'Creative Radar' carousel maker.

Turns a roundup (JSON) into 1080x1350 slides for Instagram / Facebook / LinkedIn,
plus a caption file and a zip.

  python3 social/carousel.py roundup.json out_dir

roundup.json:
{
  "title": "Creative Radar",
  "dates": "1–15 January 2027",
  "url": "https://demarsivemedia.com/?post=12",
  "groups": [
    {"name": "Ghana", "items": [
      {"name": "Chale Wote Street Art Festival", "when": "Sat 10 Jan", "where": "Jamestown, Accra",
       "image": "optional local path or https URL of an image you have the right to use"}
    ]},
    {"name": "Across Africa", "items": [...]},
    {"name": "Around the world", "items": [...]},
    {"name": "Contests and open calls", "items": [...]}
  ],
  "caption": "optional custom caption"
}
Needs: pip install playwright segno ; playwright chromium.
"""
import base64, html, json, os, sys, zipfile, pathlib
import segno
from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
W, H = 1080, 1350
PER_SLIDE = 4

ACCENTS = {  # per group: accent colour and the glow behind it
    'ghana': ('#F2B84B', 'rgba(242,184,75,.30)'),
    'africa': ('#3CCB9B', 'rgba(60,203,155,.28)'),
    'world': ('#7FB2FF', 'rgba(127,178,255,.28)'),
    'contest': ('#FF8CC6', 'rgba(255,140,198,.28)'),
}
DEFAULT = ('#C3B1FF', 'rgba(142,107,255,.34)')


def accent(name):
    n = name.lower()
    for k, v in ACCENTS.items():
        if k in n or (k == 'contest' and ('call' in n or 'grant' in n)):
            return v
    return DEFAULT


def font_css():
    out = []
    for wt in (500, 600, 800):
        b = (HERE / 'fonts' / f'inter-latin-{wt}-normal.woff2').read_bytes()
        out.append("@font-face{font-family:Inter;font-weight:%d;src:url(data:font/woff2;base64,%s) format('woff2')}"
                   % (wt, base64.b64encode(b).decode()))
    return '\n'.join(out)


def data_uri(path_or_url):
    if not path_or_url:
        return ''
    if path_or_url.startswith('http'):
        return path_or_url
    p = pathlib.Path(path_or_url)
    if not p.is_absolute():
        p = ROOT / p
    if not p.exists():
        return ''
    mime = 'image/png' if p.suffix.lower() == '.png' else 'image/jpeg'
    return f'data:{mime};base64,' + base64.b64encode(p.read_bytes()).decode()


LOGO = data_uri('assets/img/logo-white.png')

BASE_CSS = """
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:%dpx;height:%dpx;background:#050507;overflow:hidden}
body{font-family:Inter,system-ui,sans-serif;color:#fff;position:relative}
.glow{position:absolute;inset:0;background:
  radial-gradient(900px 700px at 85%% 8%%,var(--glow),transparent 62%%),
  radial-gradient(800px 640px at 0%% 100%%,rgba(142,107,255,.22),transparent 60%%)}
.grain{position:absolute;inset:0;opacity:.06;background-image:repeating-linear-gradient(0deg,#fff 0 1px,transparent 1px 3px)}
.frame{position:absolute;inset:64px;display:flex;flex-direction:column}
.top{display:flex;align-items:center;justify-content:space-between;font-size:26px;font-weight:600;color:#D6D6DA}
.brand{display:flex;align-items:center;gap:14px}
.brand img{height:46px}
.pill{padding:10px 20px;border-radius:999px;border:1.5px solid rgba(255,255,255,.25);font-size:22px}
.foot{display:flex;justify-content:space-between;align-items:center;font-size:24px;color:#A9A9B2;font-weight:500}
.foot b{color:#fff;font-weight:600}
.acc{color:var(--acc)}
""" % (W, H)


def page(body, acc, glow):
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>{font_css()}{BASE_CSS}</style></head>
<body style="--acc:{acc};--glow:{glow}"><div class="glow"></div><div class="grain"></div>
<div class="frame">{body}</div></body></html>"""


def top(n, total, label):
    return f"""<div class="top"><div class="brand"><img src="{LOGO}" alt="">Demarsive Media</div>
<div class="pill">{html.escape(label)} · {n}/{total}</div></div>"""


def cover(d, total, counts):
    acc, glow = DEFAULT
    lines = ''.join(f'<li><span style="color:{accent(g)[0]}">●</span> {html.escape(g)} <i>{c}</i></li>' for g, c in counts)
    body = f"""{top(1, total, 'Creative Radar')}
<div style="flex:1;display:flex;flex-direction:column;justify-content:center;gap:34px">
 <div style="font-size:30px;font-weight:600;letter-spacing:.18em;text-transform:uppercase;color:#C3B1FF">What's on for creatives</div>
 <h1 style="font-size:150px;line-height:.92;font-weight:800;letter-spacing:-.04em">Creative<br>Radar</h1>
 <div style="font-size:46px;font-weight:600;color:#E4DDFF">{html.escape(d['dates'])}</div>
 <ul style="list-style:none;display:grid;gap:14px;font-size:34px;font-weight:500;color:#D8D8DE;margin-top:10px">{lines}</ul>
</div>
<div class="foot"><span>Ghana · Africa · World</span><b>Swipe &rarr;</b></div>
<style>ul i{{font-style:normal;color:#8E8E99;margin-left:8px}}</style>"""
    return page(body, acc, glow)


def group_slide(g, items, n, total, part):
    acc, glow = accent(g['name'])
    start = g['items'].index(items[0]) if items else 0
    rows = []
    for i, it in enumerate(items, 1):
        img = data_uri(it.get('image', ''))
        thumb = (f'<div class="th" style="background-image:url(\'{img}\')"></div>' if img
                 else f'<div class="th num">{start + i}</div>')
        meta = ' · '.join(x for x in (it.get('when', ''), it.get('where', '')) if x)
        rows.append(f"""<div class="row">{thumb}<div class="tx">
<div class="nm">{html.escape(it['name'][:80])}</div><div class="mt">{html.escape(meta[:70])}</div></div></div>""")
    title = g['name'] + (' (cont.)' if part else '')
    body = f"""{top(n, total, 'Creative Radar')}
<div style="margin-top:70px;font-size:28px;font-weight:600;letter-spacing:.16em;text-transform:uppercase" class="acc">Creative Radar</div>
<h2 style="font-size:96px;line-height:1;font-weight:800;letter-spacing:-.03em;margin-top:14px">{html.escape(title)}</h2>
<div class="list">{''.join(rows)}</div>
<div class="foot"><span>Full details + links on <b>demarsivemedia.com</b></span><b>&rarr;</b></div>
<style>
.list{{flex:1;display:flex;flex-direction:column;justify-content:center;gap:26px;margin:20px 0 10px}}
.row{{display:flex;gap:28px;align-items:center;padding:26px;border-radius:30px;background:rgba(255,255,255,.055);border:1.5px solid rgba(255,255,255,.1)}}
.th{{flex:none;width:132px;height:132px;border-radius:22px;background:center/cover no-repeat}}
.th.num{{display:flex;align-items:center;justify-content:center;background:var(--glow);border:2px solid var(--acc);color:var(--acc);font-size:60px;font-weight:800}}
.tx{{min-width:0}}
.nm{{font-size:40px;font-weight:700;line-height:1.12;letter-spacing:-.01em;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}}
.mt{{margin-top:10px;font-size:28px;font-weight:500;color:#B9B9C2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}}
</style>"""
    return page(body, acc, glow)


def cta(d, n, total):
    acc, glow = DEFAULT
    qr = segno.make(d['url'], error='m').svg_data_uri(scale=12, dark='#050507', light='#ffffff', border=2)
    short = d['url'].replace('https://', '').replace('http://', '')
    body = f"""{top(n, total, 'Creative Radar')}
<div style="flex:1;display:flex;flex-direction:column;justify-content:center;align-items:flex-start;gap:34px">
 <h2 style="font-size:104px;line-height:.98;font-weight:800;letter-spacing:-.035em">Read the full<br>list <span class="acc">+ every link</span></h2>
 <div style="font-size:38px;font-weight:500;color:#D8D8DE;max-width:860px">Dates, places, tickets and how to enter. All on our blog.</div>
 <div style="display:flex;gap:36px;align-items:center;margin-top:16px">
  <img src="{qr}" style="width:300px;height:300px;border-radius:24px" alt="">
  <div style="display:grid;gap:16px">
   <div style="display:inline-block;padding:20px 34px;border-radius:999px;background:#C3B1FF;color:#000;font-size:40px;font-weight:800">Link in bio</div>
   <div style="font-size:30px;font-weight:600;color:#E4DDFF">{html.escape(short)}</div>
   <div style="font-size:26px;color:#A9A9B2">Scan to open</div>
  </div>
 </div>
</div>
<div class="foot"><span>Got an event? WhatsApp <b>+233 24 803 7049</b></span><b>Follow for the next one</b></div>"""
    return page(body, acc, glow)


def build(d, out):
    out = pathlib.Path(out); out.mkdir(parents=True, exist_ok=True)
    groups = [g for g in d['groups'] if g.get('items')]
    plan = []
    for g in groups:
        its = g['items']; k = (len(its) + PER_SLIDE - 1) // PER_SLIDE
        size = (len(its) + k - 1) // k  # split evenly: 5 items -> 3 + 2, not 4 + 1
        for part in range(k):
            plan.append((g, its[part * size:(part + 1) * size], part))
    total = len(plan) + 2
    pages = [cover(d, total, [(g['name'], len(g['items'])) for g in groups])]
    pages += [group_slide(g, items, i + 2, total, part) for i, (g, items, part) in enumerate(plan)]
    pages.append(cta(d, total, total))
    files = []
    with sync_playwright() as p:
        b = p.chromium.launch()
        pg = b.new_page(viewport={'width': W, 'height': H})
        for i, h in enumerate(pages, 1):
            pg.set_content(h, wait_until='load')
            pg.evaluate('document.fonts.ready')
            f = out / f'slide-{i:02d}.png'
            pg.screenshot(path=str(f))
            files.append(f)
        b.close()
    cap = d.get('caption') or default_caption(d, groups)
    (out / 'caption.txt').write_text(cap, encoding='utf-8')
    z = out / 'creative-radar-slides.zip'
    with zipfile.ZipFile(z, 'w', zipfile.ZIP_DEFLATED) as zf:
        for f in files:
            zf.write(f, f.name)
        zf.write(out / 'caption.txt', 'caption.txt')
    return files, z


def default_caption(d, groups):
    picks = []
    for g in groups:
        if g['items']:
            picks.append(f"• {g['items'][0]['name']} ({g['name']})")
    return (f"🎯 Creative Radar · {d['dates']}\n\n"
            f"What's happening for creatives in Ghana, across Africa and around the world, plus contests you can enter.\n\n"
            + '\n'.join(picks[:4]) +
            f"\n\nFull list with dates and links 👉 link in bio\n{d['url']}\n\n"
            "Got an event we should share? DM us or WhatsApp +233 24 803 7049.\n\n"
            "#CreativeRadar #GhanaCreatives #AccraEvents #AfricanCreatives #DesignGhana #FilmGhana #DemarsiveMedia")


if __name__ == '__main__':
    data = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'))
    files, z = build(data, sys.argv[2] if len(sys.argv) > 2 else 'carousel-out')
    print('\n'.join(str(f) for f in files)); print(z)
