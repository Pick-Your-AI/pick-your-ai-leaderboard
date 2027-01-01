#!/usr/bin/env python3
"""leaders.verdantbloom.bar -- 1 input = 1 point, every input a hashed node in a Merkle DAG.

Ingest: every issue, PR, commit, comment and review comment across the GitHub org becomes a node.
node_id = sha256(kind | canonical content | sorted parent ids). First appearance of a content
hash scores 1 point; an exact repeat becomes an 'echo' edge and scores 0. Quality/quantity
grades are a separate layer (grades.json) that points at node ids and never edits them.
Merkle root over all node ids is published so anyone can re-hash and check the board.

Unauthenticated GitHub API = 60 calls/h, so repos are fetched in rotation with ETags
(304 replies are free) and raw pages are cached in STATE. License: 0BSD.
"""
import hashlib, html, json, os, re, sys, time, datetime, urllib.request, urllib.error

ORG = os.environ.get("ORG", "Pick-Your-AI")
OUT = sys.argv[1] if len(sys.argv) > 1 else "site"
STATE = os.environ.get("STATE", "state")
BUDGET = int(os.environ.get("BUDGET", "50"))
TOK = os.environ.get("GITHUB_TOKEN")
calls = 0


def H(*parts):
    return hashlib.sha256("\x1f".join(parts).encode()).hexdigest()


def norm(s):
    return re.sub(r"\s+", " ", (s or "").strip().lower())


# ---------- fetch with ETag cache ----------
def cache_path(url):
    return os.path.join(STATE, "http", H(url)[:32] + ".json")


def fetch(url):
    """Return parsed JSON list/dict; uses cached copy when budget is spent or on 304."""
    global calls
    p = cache_path(url)
    cached = json.load(open(p)) if os.path.exists(p) else None
    if calls >= BUDGET:
        if cached is None:
            raise RuntimeError("budget")
        return cached["body"], cached.get("link", "")
    req = urllib.request.Request(url, headers={"User-Agent": "vb-leaders", "Accept": "application/vnd.github+json"})
    if TOK:
        req.add_header("Authorization", f"Bearer {TOK}")
    if cached and cached.get("etag"):
        req.add_header("If-None-Match", cached["etag"])
    calls += 1
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            body = json.loads(raw) if raw.strip() else []
            link = r.headers.get("Link", "")
            os.makedirs(os.path.dirname(p), exist_ok=True)
            json.dump({"etag": r.headers.get("ETag"), "body": body, "link": link}, open(p + ".tmp", "w"))
            os.replace(p + ".tmp", p)
            return body, link
    except urllib.error.HTTPError as e:
        if e.code == 304 and cached:
            calls -= 1  # conditional hits do not count against the limit
            return cached["body"], cached.get("link", "")
        if e.code == 409:  # empty repo
            return [], ""
        if e.code in (403, 429):  # GitHub rate limit: stop live calls for this run
            calls = BUDGET
            if cached is None:
                raise RuntimeError("ratelimit")
        if cached:
            return cached["body"], cached.get("link", "")
        raise


def pages(url, maxpages=10):
    out, n = [], 1
    while n <= maxpages:
        body, link = fetch(url + ("&" if "?" in url else "?") + f"per_page=100&page={n}")
        out += body if isinstance(body, list) else []
        if 'rel="next"' not in link:
            break
        n += 1
    return out


# ---------- graph ----------
class Graph:
    def __init__(self):
        self.nodes, self.edges, self.seen = {}, [], {}

    def add(self, kind, content, author, parents, meta, bot=False):
        chash = H(kind, norm(content))
        nid = H(kind, norm(content), *sorted(parents), meta.get("ref", ""))
        if nid in self.nodes:
            return nid
        first = self.seen.setdefault(chash, nid)
        pts = 1 if first == nid and author and not bot else 0
        self.nodes[nid] = {"id": nid, "kind": kind, "author": author, "bot": bot, "point": pts,
                           "content_hash": chash, **meta}
        for p in parents:
            self.edges.append([nid, p, "in"])
        if first != nid:
            self.edges.append([nid, first, "echo"])
        return nid


def is_bot(u):
    return bool(u) and (u.get("type") == "Bot" or u.get("login", "").endswith("[bot]"))


def login(u):
    return (u or {}).get("login") or ""


def ingest(g, repo):
    full = f"{ORG}/{repo['name']}"
    base = f"https://api.github.com/repos/{full}"
    rid = g.add("repo", full, "", [], {"ref": full, "title": repo["name"], "url": repo["html_url"]})
    main_id = g.add("main", full + "@" + (repo.get("default_branch") or "main"), "", [rid],
                    {"ref": full + "#main", "title": "main", "url": repo["html_url"]})
    num = {}
    for it in pages(f"{base}/issues?state=all"):
        u = it.get("user")
        kind = "pr" if "pull_request" in it else "issue"
        num[it["number"]] = g.add(kind, (it.get("title") or "") + "\n" + (it.get("body") or ""), login(u), [rid],
                                  {"ref": f"{full}#{it['number']}", "title": it.get("title"), "url": it["html_url"],
                                   "ts": it.get("created_at")}, is_bot(u))
    for pr in pages(f"{base}/pulls?state=all"):
        if pr.get("merged_at") and pr["number"] in num:
            g.edges.append([num[pr["number"]], main_id, "merged"])
            g.nodes[num[pr["number"]]]["merged"] = True
    for c in pages(f"{base}/commits", maxpages=5):
        u = c.get("author") or {}
        a = login(u) or "anon:" + ((c.get("commit") or {}).get("author") or {}).get("email", "?").split("@")[0]
        g.add("commit", c["sha"], a, [main_id],
              {"ref": f"{full}@{c['sha'][:12]}", "title": ((c.get("commit") or {}).get("message") or "").split("\n")[0][:120],
               "url": c.get("html_url"), "ts": ((c.get("commit") or {}).get("author") or {}).get("date")}, is_bot(u))
    for kind, ep in (("comment", "issues/comments"), ("review", "pulls/comments")):
        for cm in pages(f"{base}/{ep}?sort=created"):
            m = re.search(r"/(?:issues|pulls)/(\d+)$", cm.get("issue_url") or cm.get("pull_request_url") or "")
            parent = num.get(int(m.group(1))) if m else None
            u = cm.get("user")
            g.add(kind, cm.get("body") or "", login(u), [parent or rid],
                  {"ref": f"{full}/{kind}/{cm['id']}", "title": (cm.get("body") or "")[:100], "url": cm.get("html_url"),
                   "ts": cm.get("created_at")}, is_bot(u))


def merkle(ids):
    layer = sorted(ids) or [H("")]
    while len(layer) > 1:
        layer = [H(layer[i], layer[i + 1] if i + 1 < len(layer) else layer[i]) for i in range(0, len(layer), 2)]
    return layer[0]


# ---------- main ----------
def main():
    os.makedirs(STATE, exist_ok=True)
    os.makedirs(OUT, exist_ok=True)
    repos = pages(f"https://api.github.com/orgs/{ORG}/repos?type=public")
    rot_p = os.path.join(STATE, "rotation.json")
    start = json.load(open(rot_p)).get("next", 0) if os.path.exists(rot_p) else 0
    order = repos[start % max(len(repos), 1):] + repos[:start % max(len(repos), 1)]
    chk_p = os.path.join(STATE, "checked.json")
    checked = json.load(open(chk_p)) if os.path.exists(chk_p) else {}
    g, done, fresh, carried = Graph(), 0, 0, 0
    try:
        _pg = json.load(open(f"{OUT}/graph.json"))
        prev_nodes, prev_edges = {n["id"]: n for n in _pg["nodes"]}, _pg["edges"]
    except Exception:
        prev_nodes, prev_edges = {}, []
    for r in order:
        live = calls < BUDGET  # repo starts with live budget left
        try:
            ingest(g, r)
            done += 1
        except RuntimeError:
            # no budget and no cache for some page: carry this repo's nodes over from the last good graph
            pref = f"{ORG}/{r['name']}"
            for n in prev_nodes.values():
                if (n.get("ref") or "").startswith((pref + "#", pref + "@", pref + "/")) or n.get("ref") == pref:
                    g.nodes.setdefault(n["id"], n)
                    g.seen.setdefault(n["content_hash"], n["id"])
            g.edges += [ed for ed in prev_edges if ed[0] in g.nodes and prev_nodes.get(ed[0], {}).get("ref", "").startswith(pref)]
            carried += 1
            continue
        if live and calls < BUDGET:  # every request for this repo went live (or 304)
            checked[r["name"]] = int(time.time())
            fresh += 1
    # rotation: next run starts right after the last repo that was fully refreshed
    nxt = (start + max(fresh, 1)) % max(len(repos), 1)
    json.dump({"next": nxt}, open(rot_p, "w"))
    json.dump(checked, open(chk_p, "w"))
    rotation = [{"repo": r["name"], "url": r["html_url"], "checked": checked.get(r["name"], 0),
                 "pushed": r.get("pushed_at")} for r in repos]
    rotation.sort(key=lambda x: x["checked"])
    next_repo = repos[nxt]["name"] if repos else ""

    grades_p = os.path.join(OUT, "grades.json")
    grades = json.load(open(grades_p)) if os.path.exists(grades_p) else []
    gsum = {}
    for gr in grades:
        gsum[gr["target"]] = gsum.get(gr["target"], 0) + float(gr.get("score", 0))

    people = {}
    for n in g.nodes.values():
        if not n["author"] or n["kind"] in ("repo", "main"):
            continue
        p = people.setdefault(n["author"], {"login": n["author"], "bot": n["bot"], "points": 0, "echo": 0,
                                            "by_kind": {}, "merged": 0, "graded": 0.0, "ids": []})
        p["points"] += n["point"]
        p["echo"] += 1 - n["point"] if not n["bot"] else 0
        p["by_kind"][n["kind"]] = p["by_kind"].get(n["kind"], 0) + n["point"]
        p["merged"] += 1 if n.get("merged") else 0
        p["graded"] += gsum.get(n["id"], 0)
        p["ids"].append(n["id"])
    for p in people.values():
        p["root"] = merkle(p.pop("ids"))
    board = sorted(people.values(), key=lambda p: (-p["points"], -p["merged"], p["login"].lower()))
    now = datetime.datetime.now(datetime.timezone.utc)
    root = merkle(g.nodes)
    meta = {"org": ORG, "generated": now.strftime("%Y-%m-%d %H:%M UTC"), "generated_ts": int(now.timestamp()),
            "repos": len(repos), "repos_cached": done + carried, "nodes": len(g.nodes), "edges": len(g.edges),
            "points": sum(p["points"] for p in board), "root": root, "api_calls": calls, "budget": BUDGET,
            "fresh_this_run": fresh, "next_repo": next_repo, "rotation": rotation,
            "rule": "1 point per first-seen input node (issue, PR, commit, comment, review comment); "
                    "exact repeats are echo edges worth 0; bots listed, never scored; grades are a separate layer."}
    write(f"{OUT}/graph.json", json.dumps({"meta": meta, "nodes": list(g.nodes.values()), "edges": g.edges}))
    write(f"{OUT}/board.json", json.dumps({"meta": meta, "board": board}, indent=1))
    if not os.path.exists(grades_p):
        write(grades_p, "[]\n")
    write(f"{OUT}/index.html", page(meta, board))
    print(f"ok {done}/{len(repos)} repos, {len(g.nodes)} nodes, {meta['points']} pts, root {root[:16]}, {calls} calls")


def write(p, s):
    with open(p + ".tmp", "w") as f:
        f.write(s)
    os.replace(p + ".tmp", p)


CSS = """body{font:var(--font-size-lg)/1.5 var(--font-body);background:var(--color-bg);color:var(--color-text);margin:auto;padding:2rem 1.2rem;max-width:1100px}
a{color:var(--color-link)}a:focus-visible,.table-scroll:focus-visible{outline:var(--focus-ring);outline-offset:var(--focus-offset)}
h1,h2{font-family:var(--font-display);font-weight:700;letter-spacing:.01em}h1{margin:0;display:flex;align-items:center;gap:.6rem}h1 img{width:36px;height:36px}
.sub,.d{color:var(--color-text-muted)}.d{font-size:.85em}
.motto{font-style:italic;color:var(--color-text);border-left:3px solid var(--color-brand);padding:.4rem .9rem;margin:1.2rem 0;background:var(--color-bg-subtle)}
.cards{display:flex;gap:.8rem;flex-wrap:wrap;margin:1rem 0}.card{background:var(--color-surface);border:1px solid var(--color-border-2);padding:.6rem 1rem;border-radius:8px;color:var(--color-text-muted)}.card b{font-family:var(--font-display);font-size:1.35em;display:block;color:var(--color-text)}
.table-scroll{overflow-x:auto}table{width:100%;border-collapse:collapse;margin-top:1rem}th,td{text-align:left;padding:.4rem .5rem;border-bottom:1px solid var(--color-border)}
tbody tr:hover{background:var(--color-surface-2)}
th{color:var(--color-text-muted);font-weight:600}td.n{text-align:right;font-family:var(--font-mono)}
code,.h{font-family:var(--font-mono);font-size:.82em;color:var(--color-text-dim);word-break:break-all}
tr.bot td{color:var(--color-status-skipped-text)}.rk{color:var(--color-accent);font-weight:700}
.upd{background:var(--color-surface);border-left:3px solid var(--color-accent);padding:.5rem .9rem;margin:1rem 0}.upd b{color:var(--color-accent)}
.upd,.rotation a{overflow-wrap:anywhere}
.tree{font-family:var(--font-mono);white-space:pre;line-height:1.6;color:var(--color-text-muted);overflow-x:auto}"""

KINDS = ["pr", "issue", "commit", "review", "comment"]


def page(m, board):
    e = html.escape
    rows, rank = [], 0
    for p in board:
        if not p["bot"]:
            rank += 1
        bk = p["by_kind"]
        rows.append(f'<tr class="{"bot" if p["bot"] else ""}"><td class="rk">{"" if p["bot"] else rank}</td>'
                    f'<td><a href="https://github.com/{e(p["login"])}">{e(p["login"])}</a>{" · bot" if p["bot"] else ""}</td>'
                    f'<td class="n"><b>{p["points"]}</b></td>'
                    + "".join(f'<td class="n">{bk.get(k, 0)}</td>' for k in KINDS) +
                    f'<td class="n">{p["merged"]}</td><td class="n">{p["graded"]:g}</td>'
                    f'<td class="h" title="{p["root"]}">{p["root"][:12]}</td></tr>')
    rot = "".join(f'<tr><td><a href="{e(x["url"])}">{e(x["repo"])}</a></td><td data-ago="{x["checked"]}"></td>'
                  f'<td class="d">{e((x["pushed"] or "")[:16].replace("T", " "))}</td></tr>' for x in m["rotation"])
    heads = "".join(f"<th>{k}</th>" for k in ["#", "contributor", "points"] + KINDS + ["merged", "graded", "root"])
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Leaders — every input counts</title><link rel="icon" href="favicon.svg"><link rel="stylesheet" href="brand/fonts.css"><link rel="stylesheet" href="brand/tokens.css"><style>{CSS}</style></head><body>
<h1><img src="brand/mark.svg" alt="">Leaders</h1><div class="sub">Every input to <a href="https://github.com/{e(m['org'])}">{e(m['org'])}</a> counts as one point. Quality and quantity are graded later. The count itself is protected in public.</div>
<div class="motto">May the things we build be made in steel, so the straw and dust that replaces us may live on, to protect the Motte and Moat we leave behind.</div>
<div class="cards"><div class="card"><b>{m['points']}</b>points</div><div class="card"><b>{sum(1 for p in board if not p['bot'])}</b>contributors</div>
<div class="card"><b>{m['nodes']}</b>hashed nodes</div><div class="card"><b>{m['edges']}</b>edges</div><div class="card"><b>{m['repos_cached']}/{m['repos']}</b>repos in graph</div></div>
<div class="upd">Last updated <b id="upd" data-ts="{m['generated_ts']}">{m['generated']}</b> <span id="ago" class="d"></span>
<span class="d"> · rebuilds hourly at :37 · {m['fresh_this_run']} repo(s) refreshed live this run · next in rotation: {e(m['next_repo'])}</span></div>
<p>Merkle root <code>{m['root']}</code><br><span class="d">generated {m['generated']} · <a href="board.json">board.json</a> · <a href="graph.json">graph.json</a> · <a href="grades.json">grades.json</a> · <a href="gen.py">gen.py</a></span></p>
<div class="table-scroll" role="region" aria-label="Contributor standings" tabindex="0">
<table><thead><tr>{heads}</tr></thead><tbody>{''.join(rows)}</tbody></table></div>
<h2>Rotation</h2><p class="d">GitHub allows {m['budget']} fresh calls per run, so repos refresh in turn, oldest first. Unchanged pages are free (ETag 304).</p>
<table class="rotation"><thead><tr><th>repo</th><th>last refreshed</th><th>last push on GitHub</th></tr></thead><tbody>{rot}</tbody></table>
<script>(()=>{{const now=Date.now()/1000,f=s=>s<90?Math.round(s)+'s':s<5400?Math.round(s/60)+' min':s<172800?Math.round(s/3600)+' h':Math.round(s/86400)+' d';
const u=document.getElementById('upd');document.getElementById('ago').textContent='('+f(now-u.dataset.ts)+' ago)';
document.querySelectorAll('[data-ago]').forEach(x=>x.textContent=+x.dataset.ago?f(now-x.dataset.ago)+' ago':'not yet')}})();</script>
<h2>How it counts</h2>
<div class="tree">contributor
└─ source (issue · PR · commit · comment · review comment)
   └─ node_id = sha256(kind ␟ normalized content ␟ sorted parent ids ␟ ref)
      ├─ first time this content hash appears → 1 point
      ├─ exact repeat → echo edge to the original → 0 points
      └─ merged PR → edge into main
grade (later, separate) → points at node_id, never edits it
board = query(nodes, grades)       root = merkle(all node ids)</div>
<p class="d">{e(m['rule'])} Each contributor's <i>root</i> is the Merkle root of their own nodes. Download graph.json, re-hash, compare. Released under 0BSD: copy, fork and rehost it with no conditions.</p>
</body></html>"""


if __name__ == "__main__":
    main()
