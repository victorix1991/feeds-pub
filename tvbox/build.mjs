#!/usr/bin/env node
// tvbox-asm：拼装 tvbox.json + CM_BJ.m3u + CM_JS.m3u（无第三方依赖）。
//
// 输入：
//   tvbox/snapshots.json  上游源快照（sites/parses/flags/doh/rules/hosts/ads/spider）
//   tvbox/sources.json    追加的公开聚合源（可为空）
//   tvbox/probe.json      { at, results, deep }（可由 --probe 指定；缺省/损坏只降级不重排）
//   tvbox/state.json      上一轮排序状态（rank.state，可选）
// 输出（仓根）：
//   tvbox.json、tvbox-asm/CM_BJ.m3u、tvbox-asm/CM_JS.m3u、tvbox/state.json
//
// 校验保旧版：任一硬校验不过 → 退出非 0，不覆盖任何旧产物。
//   1 JSON 不合法  2 sites < 15  3 lives 不是 4 路 [live, YouTube直播, CM_BJ, CM_JS]
//   4 站点变动过半（旧 >= 20 且交集 < 旧/2）  5 产物文本含禁用域名
//   6 CM m3u 非 #EXTM3U/#EXTINF 或频道数 < 旧的一半 → 保留旧 CM（JSON 仍可提交）
//   7 上游失败（粘住不可用）→ 保旧版
//   8 旧 tvbox.json 存在但损坏/不合规 → 不认它当基线，全部重拼并标记 fullRebuild
//   deep.at 超过 36h → 不重排，沿用上一轮顺序并在状态里标 stale。
import fs from "node:fs";
import path from "node:path";

const DEFAULT_HOST = "https://gcore.jsdelivr.net/gh/victorix1991/feeds-pub@main";
const YT_SEARCH = "https://tvbox-web.sine2058.workers.dev/yt";
// 豆瓣自建：TVBox type=4 直读静态页。静态文件无法按 ?ac=videolist&t= 查询分流，
// 故全部推荐 home.json 一站 + 每分类 cat/<tid>.json 一站，分类齐全。
const DOUBAN_HOME = `${DEFAULT_HOST}/douban/home.json`;
const DOUBAN_CATS = [
  ["hot_movie", "热门电影"], ["hot_tv", "热门剧集"], ["showing", "正在热映"],
  ["tv_cn", "国产剧"], ["tv_us", "美剧"], ["tv_kr", "韩剧"], ["tv_jp", "日剧"],
  ["variety", "综艺"], ["anime", "动画"], ["top250", "豆瓣Top250"],
];
const DOUBAN_SPIDER = { key: "豆瓣分类", name: "豆瓣分类", type: 3,
  api: "https://gcore.jsdelivr.net/gh/victorix1991/feeds-pub@7cd9782ffbf5a86a6c49a066a0af891f960ca86b/douban/spider.py", // 固定版绕 gcore @main 缓存，改 spider 后同步更新此 commit
  searchable: 0, quickSearch: 0, filterable: 0, changeable: 1 };
const doubanCatSites = () => DOUBAN_CATS.map(([tid, name]) => ({
  key: `豆瓣-${tid}`, name: `豆瓣·${name}`, type: 4,
  api: `${DEFAULT_HOST}/douban/cat/${tid}.json`,
  searchable: 0, quickSearch: 0, filterable: 0, changeable: 1,
}));
const YTLIVE = `${DEFAULT_HOST}/ytlive.m3u`;
const CM_BJ_URL = `${DEFAULT_HOST}/tvbox-asm/CM_BJ.m3u`;
const CM_JS_URL = `${DEFAULT_HOST}/tvbox-asm/CM_JS.m3u`;
const SPIDER = "https://11405.kstore.space/xiaye/nm/nm.jar";
const FORBIDDEN = [/63372321\.xyz/i, /xlat\.kdns\.fr/i];
const CM_BJ_UPSTREAMS = ["https://raw.githubusercontent.com/imDazui/Tvlist-awesome-m3u-m3u8/master/m3u/%E5%8C%97%E4%BA%AC%E7%A7%BB%E5%8A%A8.m3u"];
const CM_JS_UPSTREAMS = ["https://raw.githubusercontent.com/victorix1991/m/main/i"];
const LIVE_NAMES = ["live", "YouTube直播", "CM_BJ", "CM_JS"];

const T = {
  fetchTimeoutMs: Number(process.env.TVBOX_FETCH_TIMEOUT_MS || 8000),
  retries: Number(process.env.TVBOX_FETCH_RETRIES || 2),
  probeMaxAgeMs: 36 * 3600 * 1000,
  minSites: 15,
  maxSites: 120,
  maxSearch: 30,
  maxParses: 20,
  maxRules: 120,
  churnOldMin: 20,
  staleRounds: 7,
  maxMove: 5,
  failRounds: 3,
  rankV: 6,
};

// ---------------------------------------------------------------- util
const isHttp = (u) => typeof u === "string" && /^https?:\/\//i.test(u);
const normCms = (api) => String(api || "").replace(/^https?:\/\//i, "").split("?")[0].split("#")[0].replace(/\/+$/, "").toLowerCase();
const cleanName = (s) => String(s || "").replace(/[\p{Extended_Pictographic}\u200B-\u200D\uFE0F]/gu, "").replace(/\s+/g, " ").trim();
const fpOf = (s) => [s.type, s.type === 0 || s.type === 1 ? normCms(s.api) : s.api, typeof s.ext === "string" ? s.ext : JSON.stringify(s.ext || "")].join("|");
const banned = (text) => FORBIDDEN.some((re) => re.test(text));
const SITE_FIELDS = ["key", "name", "type", "api", "searchable", "quickSearch", "filterable", "changeable", "ext", "jar", "playerType", "header", "timeout", "style", "click", "playUrl", "categories", "hide"];

// 站点名里自带的"官网/播客/只看"类站点：沿用 worker.js 的过滤规则（DROP_NAME_RE 精简版）
const DROP_NAME_RE = /网盘|夸克|UC|阿里|百度|天翼|115|盘|4K|玩偶|木偶|花卷|多多|蜡笔|虎斑|小纸条|找资源|云搜|宜搜|AliPS|推送|Alist|AList|WebDav|WebDAV|Emby|DIY|听书|儿歌|音乐|歌曲|电台|KTV|舞曲|跳舞|教学|戏曲|体育|直播|课堂|少儿|教育|墙外|Adult|成人|福利/;
const DROP_API_RE = /Pan|Alist|AList|WebDAV|Emby|DiyVod|Push|Wogg|Quark|Zhaozy|Upyunso|Yisou|AliPS|Gitcafe/;
// 备用豆瓣 csp_Douban：设计明确“不用 csp_Douban 顶替”，直接跳过
const DROP_API_BACKUP_RE = /csp_Douban/i;
const DROP_PARSE_URL_RE = /[?&]key=|qiaoji8\.com|parwix\.com|bozrc\.com/i;
const BROWSE_ONLY_RE = /短剧|直播|音乐|有声|听书|漫画|小说|相声|评书|看球|体育|广播|电台|FM/;
const BLACKLIST = ["广告", "公告", "公众号", "微信", "关注", "失效", "测试", "更新", "免责", "加群", "QQ群", "Q群", "配置", "急救"];

function log(...a) { console.log("[tvbox-asm]", ...a); }

async function fetchText(url) {
  // 本地/测试：文件路径或 file:// 直接读，不走网络
  const local = url.startsWith("file://") ? url.slice(7) : (/^\//.test(url) || /^\.\//.test(url) ? url : null);
  if (local) return fs.readFileSync(local, "utf8");
  if (url.startsWith("tvbox/") || url.startsWith("test/") || url.startsWith("tvbox-asm/")) return fs.readFileSync(url, "utf8");
  let lastErr = null;
  for (let attempt = 0; attempt <= T.retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), T.fetchTimeoutMs);
    try {
      const res = await fetch(url, { signal: ac.signal, redirect: "follow", headers: { "User-Agent": "tvbox-asm/1.0", Accept: "*/*" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text || text.length < 8) throw new Error("empty body");
      return text;
    } catch (e) {
      lastErr = e;
      if (attempt < T.retries) await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error("fetch failed");
}

// ---------------------------------------------------------------- validate live sources
function validateM3u(text) {
  const body = String(text || "").replace(/^\uFEFF/, "").trimStart();
  if (!body.startsWith("#EXTM3U")) return { ok: false, why: "缺 #EXTM3U 头" };
  const extinf = (body.match(/^#EXTINF/gm) || []).length;
  if (!extinf) return { ok: false, why: "缺 #EXTINF" };
  const urls = body.split(/\r?\n/).filter((l) => /^https?:\/\//i.test(l.trim())).length;
  return { ok: true, extinf, urls, channels: extinf };
}

async function fetchCm(kind, upstreams, oldPath) {
  // 允许用环境变量或 --cm-* 覆盖上游（自检/离线用）
  const override = process.env[`TVBOX_CM_${kind}_URL`];
  if (override) upstreams = [override];
  // 旧文件先读出来当基线
  let oldText = null;
  try { oldText = fs.readFileSync(oldPath, "utf8"); } catch { oldText = null; }
  const oldInfo = oldText ? validateM3u(oldText) : { ok: false };

  let fresh = null;
  let lastErr = null;
  for (const up of upstreams) {
    try {
      const text = await fetchText(up);
      const v = validateM3u(text);
      if (!v.ok) { lastErr = new Error(`${up}: ${v.why}`); continue; }
      fresh = { text: text.endsWith("\n") ? text : text + "\n", ...v };
      break;
    } catch (e) { lastErr = e; }
  }
  if (!fresh) return { keep: true, why: `上游失败: ${lastErr ? lastErr.message : "无可用上游"}`, old: oldInfo };
  if (oldInfo.ok && fresh.channels < Math.ceil(oldInfo.channels / 2)) {
    return { keep: true, why: `频道骤降 ${oldInfo.channels} → ${fresh.channels}`, old: oldInfo };
  }
  return { keep: false, fresh, old: oldInfo };
}

// ---------------------------------------------------------------- build config
function buildConfig(snap, probe, prevState) {
  const sites = [];
  const seenFp = new Set();
  const usedKeys = new Set();
  const parseSeen = new Set();
  const dohSeen = new Set();
  const ruleSeen = new Set();
  const flags = new Set();
  const hosts = new Set();
  const ads = new Set();
  const parses = [];
  const doh = [];
  const rules = [];

  const normalize = (raw) => {
    const s = {};
    for (const k of SITE_FIELDS) if (raw[k] !== undefined && raw[k] !== null && raw[k] !== "") s[k] = raw[k];
    s.type = Number(s.type);
    s.name = cleanName(s.name) || cleanName(s.key);
    s.key = String(s.key || s.name || "").trim();
    if (!s.key || !s.name || Number.isNaN(s.type) || typeof s.api !== "string" || !s.api.trim()) return null;
    return s;
  };
  const addSite = (s) => {
    const fp = fpOf(s);
    if (seenFp.has(fp)) return false;
    seenFp.add(fp);
    let key = s.key, n = 2;
    while (usedKeys.has(key)) key = `${s.key}_${n++}`;
    s.key = key;
    usedKeys.add(key);
    sites.push(s);
    return true;
  };

  const isFixedKey = (x) => x.key === "豆瓣自建" || x.key === "YouTube" || x.key === "豆瓣";
  const skipped = [];
  for (const raw of snap.sites || []) {
    if (!raw || typeof raw !== "object") continue;
    const s = normalize(raw);
    if (!s) continue;
    if (isFixedKey(s)) { /* 固定位站点：首页/YouTube/备用豆瓣，不过滤 */ }
    if (BLACKLIST.some((w) => s.name.includes(w))) continue;
    if (DROP_NAME_RE.test(`${s.name} ${s.key}`) || DROP_API_RE.test(s.api) || DROP_API_BACKUP_RE.test(s.api)) continue;
    // 豆瓣自建站：type=4 直读静态 home.json（全部推荐），分类站另行展开
    // 不走 spider.js / bundle.json，不挂 ext，不挂 jar
    if (s.key === "豆瓣自建" || /^__TVBOX_BASE__\/douban$/i.test(s.api) || /\/douban$/i.test(s.api)) {
      s.type = 4;
      s.api = DOUBAN_HOME;
      delete s.ext;
      delete s.jar;
      if (s.searchable === undefined) s.searchable = 0;
      if (s.quickSearch === undefined) s.quickSearch = 0;
      if (s.filterable === undefined) s.filterable = 0;
    }
    // 自引用改写：自家地址按设计换成公开可达地址
    else if (/^__TVBOX_BASE__\/yt$/i.test(s.api) || /\/yt$/i.test(s.api)) s.api = YT_SEARCH;
    if (typeof s.ext === "string" && s.ext.startsWith("__TVBOX_BASE__")) s.ext = s.ext.replace("__TVBOX_BASE__", DEFAULT_HOST);
    if (typeof s.jar === "string" && s.jar.startsWith("__TVBOX_BASE__")) s.jar = s.jar.replace("__TVBOX_BASE__", DEFAULT_HOST);
    if (s.type === 3 && !s.jar) s.jar = SPIDER;
    addSite(s);
  }
  sites.forEach((x) => {
    if (x.type === 3 && typeof x.jar === "string") x.jar = SPIDER;
    // 豆瓣自建站是 type=4 静态 JSON：不挂 ext、不挂 jar、不引用 spider.js
    if (x.key === "豆瓣自建") {
      x.type = 4;
      x.api = DOUBAN_HOME;
      delete x.ext;
      delete x.jar;
    }
  });
  if (skipped.length) log("跳过站点:", skipped.join(", "));

  for (const p of snap.parses || []) {
    if (parses.length >= T.maxParses) break;
    if (!p || !p.url) continue;
    if (DROP_PARSE_URL_RE.test(p.url)) continue;
    if (parseSeen.has(p.url)) continue;
    parseSeen.add(p.url);
    const item = { ...p, name: cleanName(p.name) || "parse" };
    if (item.type !== undefined) item.type = Number(item.type) || 0;
    parses.push(item);
  }
  for (const d of snap.doh || []) {
    if (!d || !d.url) continue;
    const url = String(d.url).replace(/dns-quer$/, "dns-query");
    if (dohSeen.has(url)) continue;
    dohSeen.add(url);
    doh.push({ ...d, url });
  }
  for (const r of snap.rules || []) {
    if (rules.length >= T.maxRules) break;
    if (!r || typeof r !== "object") continue;
    const k = JSON.stringify([r.hosts || r.host, r.regex || r.rule, r.script]);
    if (ruleSeen.has(k)) continue;
    ruleSeen.add(k);
    rules.push(r);
  }
  (snap.flags || []).forEach((f) => typeof f === "string" && flags.add(f));
  (snap.ads || []).forEach((a) => typeof a === "string" && ads.add(a));
  (snap.hosts || []).forEach((h) => typeof h === "string" && hosts.add(h));

  // 首页/YouTube/备用豆瓣 固定位置
  const isFixed = isFixedKey;
  const home = sites.find((x) => x.key === "豆瓣自建") || null;
  const doubanCats = home ? doubanCatSites() : [];
  const yt = sites.find((x) => x.key === "YouTube") || null;
  const backup = sites.find((x) => x.key === "豆瓣") || null;
  const isCandidate = (x) => x !== home && !doubanCats.includes(x) && x !== backup && x !== yt && Number(x.searchable ?? 1) !== 0 && !BROWSE_ONLY_RE.test(x.name);
  const candidates = sites.filter(isCandidate);
  const pool = candidates;

  // ---- rank（沿用 worker.js rankSites 的核心：deep 决定 tier，上一轮 order 保持顺序）
  const deep = probe && probe.deep ? probe.deep : null;
  const deepAt = deep && deep.at ? deep.at : null;
  const deepAgeMs = deepAt ? Date.now() - Date.parse(deepAt) : null;
  const deepFresh = deepAt && Number.isFinite(deepAgeMs) && deepAgeMs <= T.probeMaxAgeMs;
  const prev = prevState && typeof prevState === "object" ? prevState : { round: null, order: [], fail: {}, ms: {}, play: {} };
  const newRound = !!(deepFresh && deepAt !== prev.round);
  const reRank = newRound || prev.v !== T.rankV;
  const stale = !deepFresh;

  const meta = new Map();
  const fail = {}, msHist = {}, playHist = {};
  pool.forEach((x, i) => {
    const fp = fpOf(x);
    const d = deep && deep.cms ? deep.cms[x.api] : null;
    let tier = 1, ms = Infinity;
    if (d && d.r === "ok") { tier = 0; ms = Number(d.ms) || Infinity; }
    else if (d && d.r === "empty") { tier = 2; ms = Number(d.ms) || Infinity; }
    let f = (prev.fail && prev.fail[fp]) || 0;
    if (newRound) { if (tier === 2) f++; else if (tier === 0) f = 0; }
    if (f) fail[fp] = f;
    let h = ((prev.ms && prev.ms[fp]) || []).slice(-T.staleRounds);
    if (newRound && tier === 0 && Number.isFinite(ms)) h = [...h, ms].slice(-T.staleRounds);
    if (h.length) msHist[fp] = h;
    const avg = h.length ? h.reduce((a, b) => a + b, 0) / h.length : ms;
    let ph = ((prev.play && prev.play[fp]) || []).slice(-T.staleRounds);
    if (newRound && d && d.r === "ok" && d.play && d.play.why !== "no-m3u8") ph = [...ph, { p: d.play.p ? 1 : 0, t: d.play.ttfb || null, k: d.play.kbps || null }].slice(-T.staleRounds);
    if (ph.length) playHist[fp] = ph;
    const okp = ph.filter((r) => r.p);
    const rate = ph.length ? okp.length / ph.length : null;
    const pt = okp.length ? okp.reduce((a, r) => a + (r.t || 8000), 0) / okp.length : Infinity;
    const pk = okp.length ? okp.reduce((a, r) => a + (r.k || 0), 0) / okp.length : 0;
    let g = tier === 2 ? 4 : /4k/i.test(x.name) ? 0 : /2k|蓝光/i.test(x.name) ? 1 : tier === 0 ? 2 : 3;
    g += 1;
    if (rate !== null) g = rate >= 0.34 ? 0 : 6;
    meta.set(x, { fp, tier, avg, rate, pt, pk, g, i, out: f >= T.failRounds });
  });

  const prevOrder = Array.isArray(prev.order) ? prev.order : [];
  const prevIdx = new Map(prevOrder.map((fp, i) => [fp, i]));
  const pIdx = (x) => (prevIdx.has(meta.get(x).fp) ? prevIdx.get(meta.get(x).fp) : Infinity);
  const cmp = reRank
    ? (a, b) => {
        const A = meta.get(a), B = meta.get(b);
        const ra = A.rate === null ? -1 : A.rate, rb = B.rate === null ? -1 : B.rate;
        return A.g - B.g
          || (A.g === 0 || A.g === 6 ? rb - ra || B.pk - A.pk || (A.pt === B.pt ? 0 : A.pt < B.pt ? -1 : 1) || A.avg - B.avg : A.g === 3 ? A.avg - B.avg : 0)
          || pIdx(a) - pIdx(b) || A.i - B.i;
      }
    : (a, b) => pIdx(a) - pIdx(b) || meta.get(a).i - meta.get(b).i;

  const rest = pool.filter((x) => !meta.get(x).out && meta.get(x).g !== 6);
  const doomed = pool.filter((x) => meta.get(x).g === 6);
  let members = rest.sort(cmp).slice(0, T.maxSearch);
  // 排序抖动抑制（MAX_MOVE）：新站位离旧站位不超过 MAX_MOVE
  if (reRank && prevIdx.size && prev.v === T.rankV) {
    const pm = new Map(prevOrder.map((fp, i) => [fp, i]));
    const want = new Map(members.map((x, i) => [x, i]));
    const lo = (x) => (pm.has(meta.get(x).fp) ? pm.get(meta.get(x).fp) - T.maxMove : -Infinity);
    const hi = (x) => (pm.has(meta.get(x).fp) ? pm.get(meta.get(x).fp) + T.maxMove : Infinity);
    const left = [...members], out = [];
    for (let t = 0; left.length; t++) {
      const byHi = [...left].sort((a, b) => hi(a) - hi(b));
      let pick = null;
      for (let k = 0; k < byHi.length; k++) if (hi(byHi[k]) <= t + k) { pick = byHi[0]; break; }
      if (!pick) pick = left.filter((x) => lo(x) <= t).sort((a, b) => want.get(a) - want.get(b))[0] || byHi[0];
      out.push(pick);
      left.splice(left.indexOf(pick), 1);
    }
    members = out;
  }
  members = [...members, ...doomed.filter((x) => rest.includes(x))];
  members.forEach((x) => { x.searchable = 1; x.quickSearch = 1; });

  const flagsArr = [...flags], hostsArr = [...hosts], adsArr = [...ads];

  const built = {
    spider: snap.spider || SPIDER,
    sites: [home, ...(home ? [DOUBAN_SPIDER] : []), ...doubanCats, ...members, yt, backup].filter(Boolean),
    lives: [
      { name: "live", type: 0, url: "http://mg.cttv.vip/migu.php", epg: "http://san.qquu.bid:5678/index.php/?ch={name}&date={date}", logo: "https://www.cttv.vip/ys/images/{name}.png" },
      { name: "YouTube直播", type: 0, url: YTLIVE, timeout: 15 },
      { name: "CM_BJ", type: 0, url: CM_BJ_URL, playerType: 2, timeout: 10 },
      { name: "CM_JS", type: 0, url: CM_JS_URL, playerType: 2, timeout: 10 },
    ],
    parses, flags: flagsArr, doh, rules, hosts: hostsArr, ads: adsArr,
  };
  // wallpaper 去掉（设计明确）

  const newState = {
    v: T.rankV,
    round: newRound ? deepAt : prev.round,
    order: members.filter((x) => !isFixed(x)).map((x) => fpOf(x)),
    fail, ms: msHist, play: playHist,
    stale,
    staleWhy: stale ? (deepAt ? `deep.at 超过 ${T.probeMaxAgeMs / 3600000}h` : "deep 缺省") : undefined,
    at: new Date().toISOString(),
  };
  const info = { newRound, reRank, stale, deepAt, deepAgeMs, candidates: pool.length, members: members.length };
  return { config: built, state: newState, info };
}

// ---------------------------------------------------------------- validation
function validateConfig(cfg, oldSites) {
  const errs = [];
  if (!cfg || typeof cfg !== "object") return ["配置不是对象"];
  const need = ["sites", "lives", "parses", "flags", "doh", "rules", "hosts", "ads", "spider"];
  for (const k of need) if (!(k in cfg)) errs.push(`缺字段 ${k}`);
  if (!Array.isArray(cfg.sites)) errs.push("sites 不是数组");
  else if (cfg.sites.length < T.minSites) errs.push(`sites ${cfg.sites.length} < ${T.minSites}`);
  const names = (cfg.lives || []).map((l) => l && l.name);
  if (JSON.stringify(names) !== JSON.stringify(LIVE_NAMES)) errs.push(`lives 不是 4 路 [${LIVE_NAMES}]，实际 [${names}]`);
  if (!isHttp(cfg.spider) || !/nm\.jar$/i.test(cfg.spider)) errs.push(`spider 不是 nm.jar: ${cfg.spider}`);
  // 豆瓣自建：全部推荐 + 10 分类站，type=4 直读静态页；不挂 ext/jar，不引用 spider.js
  const db = (cfg.sites || []).find((s) => s && s.key === "豆瓣自建");
  if (db) {
    if (db.type !== 4) errs.push(`豆瓣自建 type 应为 4，实际 ${db.type}`);
    if (db.api !== DOUBAN_HOME) errs.push(`豆瓣自建 api 应为 ${DOUBAN_HOME}，实际 ${db.api}`);
    if ("ext" in db) errs.push("豆瓣自建不应挂 ext");
    if ("jar" in db) errs.push("豆瓣自建不应挂 jar");
    for (const want of doubanCatSites()) {
      const got = (cfg.sites || []).find((s) => s && s.key === want.key);
      if (!got) errs.push(`缺豆瓣分类站 ${want.key}`);
      else if (got.type !== 4 || got.api !== want.api || "ext" in got || "jar" in got)
        errs.push(`豆瓣分类站 ${want.key} 不合规: ${JSON.stringify(got)}`);
    }
  }
  const dj = JSON.stringify(cfg);
  const dsp = (cfg.sites || []).find((x) => x && x.key === "豆瓣分类");
  if (db && (!dsp || dsp.type !== 3 || dsp.api !== DOUBAN_SPIDER.api)) errs.push("缺豆瓣分类单站");
  if (/douban\/spider\.js/i.test(dj)) errs.push("产物引用了 douban/spider.js");
  if (/douban\/bundle\.json/i.test(dj)) errs.push("产物引用了 douban/bundle.json");
  if ("wallpaper" in cfg) errs.push("wallpaper 应去掉");
  if (oldSites && oldSites.length >= T.churnOldMin) {
    const oldSet = new Set(oldSites);
    const newNames = cfg.sites.map((s) => s.name).filter((n) => oldSet.has(n));
    const kept = new Set(newNames).size;
    if (kept < oldSites.length / 2) errs.push(`站点变动过半：旧 ${oldSites.length} 站仅保留 ${kept}`);
  }
  return errs;
}

// ---------------------------------------------------------------- main
async function main() {
  const root = process.cwd();
  const args = process.argv.slice(2);
  const argOf = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  const snapPath = argOf("--snapshots") || path.join(root, "tvbox/snapshots.json");
  const probePath = argOf("--probe") || path.join(root, "tvbox/probe.json");
  const statePath = argOf("--state") || path.join(root, "tvbox/state.json");
  const outJson = argOf("--out") || path.join(root, "tvbox.json");
  const outDir = argOf("--outdir") || path.join(root, "tvbox-asm");
  const dryRun = args.includes("--dry-run");

  const fail = (why) => { console.error("[tvbox-asm] FAIL:", why); console.error("[tvbox-asm] 保旧版：未覆盖任何产物"); process.exit(1); };

  // 1) 读上游快照（这是唯一必需的上游；读不到即上游失败 → 保旧版）
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(snapPath, "utf8"));
  } catch (e) {
    fail(`上游快照不可读 ${snapPath}: ${e.message}`);
    return;
  }
  if (!Array.isArray(snap.sites) || !snap.sites.length) fail("上游快照 sites 为空");

  // 2) 读 probe（缺省/损坏只是不重排，不算失败）
  let probe = null;
  try { probe = JSON.parse(fs.readFileSync(probePath, "utf8")); log("probe:", probePath, "at=" + (probe.at || "?")); }
  catch (e) { log("probe 缺省/不可读，降级不重排:", e.message); probe = null; }

  // 3) 读上一轮状态与旧产物
  let prevState = null;
  try { prevState = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch { /* 首轮 */ }
  let oldConfig = null;
  try { oldConfig = JSON.parse(fs.readFileSync(outJson, "utf8")); } catch { oldConfig = null; }
  let oldSites = null;
  if (oldConfig && Array.isArray(oldConfig.sites) && oldConfig.sites.length >= T.churnOldMin) {
    oldSites = oldConfig.sites.map((s) => s.name);
  } else if (oldConfig) {
    log("旧 tvbox.json 站数不足，不当作变动基线");
  }

  // 4) 拼装
  const built = buildConfig(snap, probe, prevState);
  const { config, state, info } = built;
  log(`拼装完成：sites=${config.sites.length} lives=${config.lives.length} parses=${config.parses.length} flags=${config.flags.length} doh=${config.doh.length} rules=${config.rules.length} hosts=${config.hosts.length} ads=${config.ads.length}`);
  log("rank:", JSON.stringify(info));

  // 5) 硬校验（先序列化，保证"输出 JSON 非法"也能抓到）
  const jsonText = JSON.stringify(config, null, 1) + "\n";
  let parsedBack = null;
  try { parsedBack = JSON.parse(jsonText); } catch (e) { fail(`输出 JSON 不合法: ${e.message}`); return; }
  const errs = validateConfig(parsedBack, oldSites);
  if (errs.length) fail(`校验不通过: ${errs.join("; ")}`);
  if (banned(jsonText)) fail("产物含禁用域名");

  // 6) CM（各自独立校验，失败保留旧文件但不影响 JSON）
  const cmResults = {};
  const cmArg = (k) => argOf(`--cm-${k}`);
  if (cmArg("bj")) CM_BJ_UPSTREAMS.splice(0, CM_BJ_UPSTREAMS.length, cmArg("bj"));
  if (cmArg("js")) CM_JS_UPSTREAMS.splice(0, CM_JS_UPSTREAMS.length, cmArg("js"));
  cmResults.CM_BJ = await fetchCm("BJ", CM_BJ_UPSTREAMS, path.join(outDir, "CM_BJ.m3u"));
  cmResults.CM_JS = await fetchCm("JS", CM_JS_UPSTREAMS, path.join(outDir, "CM_JS.m3u"));
  for (const [k, r] of Object.entries(cmResults)) {
    if (r.keep) log(`CM ${k}: 保留旧文件（${r.why}）`);
    else log(`CM ${k}: 更新 ${r.fresh.channels} 频道`);
  }

  if (dryRun) { log("dry-run：不写文件"); return; }

  // 7) 落盘（全部校验通过才写）
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outJson, jsonText);
  for (const [k, r] of Object.entries(cmResults)) {
    const p = path.join(outDir, `${k}.m3u`);
    if (r.keep) {
      if (!fs.existsSync(p)) log(`CM ${k}: 无旧文件且上游失败，跳过`);
      continue;
    }
    if (banned(r.fresh.text)) { log(`CM ${k}: 含禁用域名，保留旧文件`); continue; }
    fs.writeFileSync(p, r.fresh.text);
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 1) + "\n");
  log("写入完成：", outJson, Object.keys(cmResults).map((k) => `${k}=${cmResults[k].keep ? "kept" : "updated"}`).join(" "));
  if (info.stale) log("STALE：deep 过期，本轮未重排，沿用上一轮顺序");
}

main().catch((e) => { console.error("[tvbox-asm] 未预期错误:", e && e.stack || e); process.exit(1); });
