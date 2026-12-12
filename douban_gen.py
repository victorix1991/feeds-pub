#!/usr/bin/env python3
"""Douban recommend (TVBox T4) static generator.
Same logic/output as the T4 server it replaces: home + first MAXPG pages of each class,
written as one bundle (douban/bundle.json).

Resilience: a category whose first page fails is carried over verbatim from the
previous bundle (checked out at the output path before we run); only if fewer than
half of the categories were fetched fresh this round do we refuse to publish.
Exit 1 (and write nothing) if validation fails."""
import json, math, os, sys, time, urllib.request, urllib.error

PAGE, MAXPG, MIN_GAP = 30, 10, 0.6
UA = ("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36")
API = "https://m.douban.com/rexxar/api/v2/subject_collection/{}/items?start={}&count={}"
PIC_REF = "@Referer=https://movie.douban.com/"
CLASSES = [
    ("hot_movie", "热门电影", "movie_hot_gaia"),
    ("hot_tv", "热门剧集", "tv_hot"),
    ("showing", "正在热映", "movie_showing"),
    ("tv_cn", "国产剧", "tv_domestic"),
    ("tv_us", "美剧", "tv_american"),
    ("tv_kr", "韩剧", "tv_korean"),
    ("tv_jp", "日剧", "tv_japanese"),
    ("variety", "综艺", "tv_variety_show"),
    ("anime", "动画", "tv_animation"),
    ("top250", "豆瓣Top250", "movie_top250"),
]
HOME = [("movie_real_time_hotest", 10), ("tv_real_time_hotest", 10)]
_last = [0.0]
stat = {"req": 0, "fail": 0, "codes": {}}


def upstream(coll, start, count):
    req = urllib.request.Request(API.format(coll, start, count), headers={
        "User-Agent": UA, "Referer": "https://m.douban.com/",
        "Accept": "application/json", "Accept-Language": "zh-CN,zh;q=0.9"})
    last = None
    for _ in range(2):
        gap = MIN_GAP - (time.time() - _last[0])
        if gap > 0:
            time.sleep(gap)
        stat["req"] += 1
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                _last[0] = time.time()
                stat["codes"][r.status] = stat["codes"].get(r.status, 0) + 1
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            _last[0] = time.time()
            stat["codes"][e.code] = stat["codes"].get(e.code, 0) + 1
            last = e
            if e.code < 500:
                break
        except Exception as e:
            _last[0] = time.time()
            last = e
        time.sleep(1.5)
    stat["fail"] += 1
    print(f"fail {coll}@{start}: {last}", flush=True)
    return None


def slim(i):
    pic = ((i.get("pic") or {}).get("normal") or (i.get("cover") or {}).get("url") or "")
    r = (i.get("rating") or {}).get("value") or 0
    year = i.get("year") or ""
    remark = f"{r}分" if r else "暂无评分"
    if year:
        remark += f" {year}"
    return {"vod_id": "msearch:" + str(i.get("id") or i.get("title") or ""),
            "vod_name": i.get("title") or "",
            "vod_pic": (pic + PIC_REF) if pic else "",
            "vod_remarks": remark}


def fetch(coll, start, count):
    d = upstream(coll, start, count)
    if not d:
        return {"total": 0, "items": []}
    return {"total": int(d.get("total") or 0),
            "items": [slim(i) for i in (d.get("subject_collection_items") or [])]}


def load_prev(path):
    """Previous published bundle at the output path; None if absent/unreadable."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            prev = json.load(f)
    except Exception:
        return None
    if not isinstance(prev, dict):
        return None
    if not isinstance(prev.get("c"), dict):
        return None
    return prev


def prev_cat_pages(prev, tid):
    """Pages of a category from the previous bundle, keys kept as-is."""
    if not prev:
        return None
    c = prev.get("c") or {}
    pages = {k: v for k, v in c.items() if isinstance(k, str) and k.startswith(tid + "_")}
    return pages or None


def prev_cat_at(prev, tid):
    """When the previous bundle's data for tid was last freshly fetched."""
    if not prev:
        return None
    cat_at = prev.get("cat_at") or {}
    v = cat_at.get(tid)
    if isinstance(v, (int, float)):
        return int(v)
    at = prev.get("at")
    if isinstance(at, (int, float)):
        return int(at)
    return None


def main():
    now = int(time.time())
    out = sys.argv[1] if len(sys.argv) > 1 else "douban/bundle.json"
    prev = load_prev(out)
    lst = []
    for coll, n in HOME:
        lst += fetch(coll, 0, n)["items"]
    home_stale = False
    if not lst and prev:
        plist = (prev.get("home") or {}).get("list")
        if isinstance(plist, list) and plist:
            lst = plist
            home_stale = True
    if not lst:
        lst = fetch("movie_hot_gaia", 0, 20)["items"]
    home = {"class": [{"type_id": t, "type_name": n} for t, n, _ in CLASSES], "filters": {}, "list": lst}
    cats, bad, stale, missing, cat_at = {}, [], [], [], {}
    fresh = 0
    for tid, _, coll in CLASSES:
        pages = []
        first = fetch(coll, 0, PAGE)
        if not first["items"]:
            pp = prev_cat_pages(prev, tid)
            if pp:
                cats.update(pp)
                stale.append(tid)
                a = prev_cat_at(prev, tid)
                if a is not None:
                    cat_at[tid] = a
            else:
                bad.append(tid)
                missing.append(tid)
            continue
        fresh += 1
        cat_at[tid] = now
        total = first["total"] or len(first["items"])
        want = min(MAXPG, max(1, math.ceil(total / PAGE)))
        pages.append(first)
        for pg in range(2, want + 1):
            d = fetch(coll, (pg - 1) * PAGE, PAGE)
            if not d["items"]:
                break
            pages.append(d)
        pc = len(pages)
        for pg, d in enumerate(pages, 1):
            cats[f"{tid}_{pg}"] = {"page": pg, "pagecount": pc, "limit": PAGE, "total": total, "list": d["items"]}
    print(f"STAT req={stat['req']} fail={stat['fail']} codes={stat['codes']} home={len(lst)} pages={len(cats)} bad={bad} "
          f"fresh={fresh} stale={stale} missing={missing}", flush=True)
    for tid in stale:
        a = cat_at.get(tid)
        age_h = round((now - a) / 3600.0, 1) if a is not None else None
        if age_h is None:
            print(f"STALE {tid} age_h=unknown", flush=True)
        else:
            print(f"STALE {tid} age_h={age_h:.1f}", flush=True)
            if age_h > 24:
                print(f"::warning::douban category {tid} stale for {age_h:.1f}h (>24h)", flush=True)
    if fresh * 2 < len(CLASSES) or not lst:
        print("VALIDATION FAIL: not writing", flush=True)
        return 1
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    bundle = {"v": 1, "at": now, "home": home, "c": cats, "cat_at": cat_at, "stale": stale}
    with open(out + ".tmp", "w") as f:
        json.dump(bundle, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(out + ".tmp", out)
    sp = os.environ.get("GITHUB_STEP_SUMMARY")
    if sp:
        try:
            lines = [
                "## 豆瓣静态包生成小结",
                "",
                f"- 新鲜分类：{fresh}/{len(CLASSES)}（{', '.join(t for t, _, _ in CLASSES if t not in stale and t not in missing) or '-'}）",
                f"- 沿用上一版：{', '.join(stale) or '-'}",
                f"- 缺席分类：{', '.join(missing) or '-'}",
            ]
            if home_stale:
                lines.append("- home 列表：沿用上一版")
            for tid in stale:
                a = cat_at.get(tid)
                if a is not None:
                    lines.append(f"  - {tid} 已沿用 {((now - a) / 3600.0):.1f}h")
            with open(sp, "a", encoding="utf-8") as f:
                f.write("\n".join(lines) + "\n")
        except Exception as e:
            print(f"summary write failed: {e}", flush=True)
    note = f"home={len(lst)} pages={len(cats)} req={stat['req']} fail={stat['fail']} stale={','.join(stale) or '-'}"
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            f.write(f"note={note}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
