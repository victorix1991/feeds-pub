#!/usr/bin/env python3
"""Douban recommend (TVBox T4) static generator.
Same logic/output as the T4 server it replaces: home + first MAXPG pages of each class,
written as one bundle (douban/bundle.json).

Static type=4 pages are written next to the bundle: home.json (全部推荐, first page
of every category merged) plus cat/<tid>.json per category (all fetched pages of
that category merged, de-duplicated by vod_id). A static file cannot route by the
?ac=videolist&t=... query a type=4 client sends, so each category gets its own
file (and its own site in tvbox.json) instead of one site with many classes.
Entries keep the bundle's slim() format; the bundle itself is unchanged. All files
are serialized and validated in memory first and only then swapped in via
.tmp + os.replace, so a validation failure leaves no file overwritten.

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
ITEM_KEYS = ("vod_id", "vod_name", "vod_pic", "vod_remarks")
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


def bundle_home_json(bundle):
    """TVBox type=4 home page built from a bundle: class=全部推荐, list=各分类第一页
    merged and de-duplicated by vod_id (CLASSES order, first occurrence wins).
    Pure function of the bundle; items are reused verbatim (slim() format)."""
    cats = bundle.get("c") or {}
    lst, seen = [], set()
    for tid, name, _ in CLASSES:
        pg = cats.get(f"{tid}_1")
        if not isinstance(pg, dict):
            continue
        for it in pg.get("list") or []:
            vid = it.get("vod_id") if isinstance(it, dict) else None
            if not vid or vid in seen:
                continue
            seen.add(vid)
            lst.append(it)
    return {"class": [{"type_id": "all", "type_name": "全部推荐"}], "filters": {},
            "page": 1, "pagecount": 1, "limit": len(lst), "total": len(lst), "list": lst}


def bundle_cat_jsons(bundle):
    """{tid: type=4 page} per category: class=[该分类], list=该分类全部页合并去重。"""
    cats = bundle.get("c") or {}
    out = {}
    for tid, name, _ in CLASSES:
        lst, seen, pg = [], set(), 1
        while isinstance(cats.get(f"{tid}_{pg}"), dict):
            for it in cats[f"{tid}_{pg}"].get("list") or []:
                vid = it.get("vod_id") if isinstance(it, dict) else None
                if not vid or vid in seen:
                    continue
                seen.add(vid)
                lst.append(it)
            pg += 1
        out[tid] = {"class": [{"type_id": tid, "type_name": name}], "filters": {},
                    "page": 1, "pagecount": 1, "limit": len(lst), "total": len(lst), "list": lst}
    return out


def validate_home_json(home, want_class=None):
    """Errors list for a home.json payload that isn't a usable type=4 home page."""
    errs = []
    if not isinstance(home, dict):
        return ["not an object"]
    want = ["class", "filters", "page", "pagecount", "limit", "total", "list"]
    for k in want:
        if k not in home:
            errs.append(f"missing {k}")
    if set(home) - set(want):
        errs.append(f"extra keys {sorted(set(home) - set(want))}")
    want_class = want_class or [{"type_id": "all", "type_name": "全部推荐"}]
    if home.get("class") != want_class:
        errs.append(f"class != {want_class}")
    if home.get("filters") != {}:
        errs.append("filters != {}")
    for k in ("page", "pagecount"):
        if home.get(k) != 1:
            errs.append(f"{k} != 1")
    lst = home.get("list")
    if not isinstance(lst, list) or not lst:
        errs.append("list empty")
        return errs
    for k in ("limit", "total"):
        if not isinstance(home.get(k), int) or isinstance(home.get(k), bool) or home.get(k) != len(lst):
            errs.append(f"{k} != len(list)={len(lst)}")
    seen = set()
    for i, it in enumerate(lst):
        if not isinstance(it, dict):
            errs.append(f"list[{i}] not an object")
            break
        if set(it) != set(ITEM_KEYS):
            errs.append(f"list[{i}] keys {sorted(it)}")
            break
        vid = it.get("vod_id")
        if not isinstance(vid, str) or not vid:
            errs.append(f"list[{i}] bad vod_id")
            break
        if vid in seen:
            errs.append(f"list[{i}] duplicate vod_id {vid}")
            break
        seen.add(vid)
        if not isinstance(it.get("vod_name"), str) or not isinstance(it.get("vod_pic"), str) \
                or not isinstance(it.get("vod_remarks"), str):
            errs.append(f"list[{i}] bad field types")
            break
    return errs


def write_atomic(target, text):
    tmp = target + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, target)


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
    bundle = {"v": 1, "at": now, "home": home, "c": cats, "cat_at": cat_at, "stale": stale}
    home_json = bundle_home_json(bundle)
    cat_jsons = bundle_cat_jsons(bundle)
    herrs = validate_home_json(home_json)
    for tid, name, _ in CLASSES:
        herrs += [f"cat/{tid}: {e}" for e in
                  validate_home_json(cat_jsons[tid], [{"type_id": tid, "type_name": name}])]
    if herrs:
        # 静态页是 type=4 站点的首页，空了就不能发布；同样一个字节也不写
        print("VALIDATION FAIL (static pages): " + "; ".join(herrs) + " -- not writing", flush=True)
        return 1
    dump = lambda o: json.dumps(o, ensure_ascii=False, separators=(",", ":"))
    bundle_text, home_text = dump(bundle), dump(home_json)
    cat_texts = {tid: dump(cat_jsons[tid]) for tid, _, _ in CLASSES}
    # re-parse what we are about to write: nothing lands on disk unless all parse
    try:
        for t in [bundle_text, home_text, *cat_texts.values()]:
            json.loads(t)
    except Exception as e:
        print(f"VALIDATION FAIL (serialize): {e} -- not writing", flush=True)
        return 1
    base = os.path.dirname(out) or "."
    home_out = os.path.join(base, "home.json")
    os.makedirs(os.path.join(base, "cat"), exist_ok=True)
    write_atomic(out, bundle_text)
    write_atomic(home_out, home_text)
    for tid, _, _ in CLASSES:
        write_atomic(os.path.join(base, "cat", f"{tid}.json"), cat_texts[tid])
    print(f"HOME_JSON {home_out} limit={home_json['limit']} total={home_json['total']} "
          f"classes={len(home_json['class'])}", flush=True)
    print("CAT_JSON " + " ".join(f"{tid}={cat_jsons[tid]['total']}" for tid, _, _ in CLASSES), flush=True)
    sp = os.environ.get("GITHUB_STEP_SUMMARY")
    if sp:
        try:
            lines = [
                "## 豆瓣静态包生成小结",
                "",
                f"- 新鲜分类：{fresh}/{len(CLASSES)}（{', '.join(t for t, _, _ in CLASSES if t not in stale and t not in missing) or '-'}）",
                f"- 沿用上一版：{', '.join(stale) or '-'}",
                f"- 缺席分类：{', '.join(missing) or '-'}",
                f"- home.json：{home_json['total']} 条（各分类第一页按 vod_id 去重）",
                "- cat/*.json：" + "、".join(f"{name} {cat_jsons[tid]['total']} 条" for tid, name, _ in CLASSES),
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
    note = (f"home={len(lst)} pages={len(cats)} req={stat['req']} fail={stat['fail']} "
            f"stale={','.join(stale) or '-'} home_json={home_json['total']}")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            f.write(f"note={note}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
