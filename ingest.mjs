// Shared RSS -> core-ingest helper (阶段 3 双写，D-030).
// 解析 RSS/Atom 条目，分批 POST 到 core-ingest；另提供"无变化跳过 / 增量解析 / 失败隔离"入口 ingestFeed()。
// 不碰旧路，不含密钥。INGEST_URL 是阶段 3 定死的采集入口（ingest.63372321.xyz 已绑 core-ingest），见阶段 3 草案第四节。
//
// 2026-12-15 无变化跳过 + 增量解析（zc2-yarr-parse）：
//   - 每源状态（etag / last-modified / XML sha256，合计 < 1KB，不含任何 feed 内容）由调用方写到 Actions cache 里的状态文件；
//   - 抓取时带上趟的 If-None-Match / If-Modified-Since；304 或 XML 哈希与上趟相同 → 不解析、不 POST（unchanged）；
//   - 其余源才解析并 POST（changed）；状态丢失 = 空状态 → 全部源当 changed 全量跑一趟自愈，不报错；
//   - 抓取失败 / XML 坏 / 解析失败 / ingest 失败只判本源失败（failed），不影响其它源；只有 POST 成功才更新该源状态。
// 失败隔离（同次改动）：0 个源 → exit 1；全部源失败 → exit 1；部分失败 → exit 0 但汇总标明 partial。
// 日志只打计数 / 状态，不打 feed 内容、URL、token。
// feeds-pub/ingest.mjs 与 bak/scripts/feeds/ingest.mjs 必须保持一致（逐字节相同）。
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { XMLParser, XMLValidator } from "fast-xml-parser";

export const INGEST_URL = "https://ingest.63372321.xyz/v1/ingest/batches";
const MAX_ITEMS_PER_BATCH = 200; // 每订阅每批 ≤200 条（不变）
const MAX_BATCH_BYTES = 200000; // 任务上限；服务端上限 262144，取更严的 200000
const FETCH_TIMEOUT_MS = 25000;
const POST_TIMEOUT_MS = 30000;
const ACCEPT = "application/rss+xml, application/atom+xml, application/xml, text/xml, */*";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  isArray: (name) => name === "item" || name === "entry" || name === "media:content" || name === "media:thumbnail",
  trimValues: true,
});

function text(v) {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  if (typeof v === "object") return text(v["#text"] ?? v["@_href"] ?? "");
  return "";
}

function firstImg(html) {
  if (!html) return null;
  const m = String(html).match(/<img[^>]+src=["'](https?:\/\/[^"'\s]+)["']/i);
  return m ? m[1].slice(0, 1000) : null;
}

function plainText(html) {
  return String(html || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function mediaUrl(entry) {
  for (const key of ["media:content", "media:thumbnail"]) {
    const v = entry[key];
    const list = Array.isArray(v) ? v : v ? [v] : [];
    for (const it of list) {
      const u = typeof it === "object" ? it["@_url"] : null;
      if (typeof u === "string" && /^https?:\/\//.test(u)) return u.slice(0, 1000);
    }
  }
  return null;
}

// 解析 RSS 2.0 / Atom / RDF。返回 { items, skipped }；items 已是 ingest 条目形状。
// guid 取 <guid> 无则取 <link>；published_at 取 <pubDate>，解析失败取抓取时间（秒）。
// 注：不在这里改条数上限 / 保留期（≤200 条、NEA 30 天规矩不在这片代码里）。
export function parseRss(xml, fetchedAtSec) {
  const doc = parser.parse(xml);
  const raw = doc?.rss?.channel?.item ?? doc?.feed?.entry ?? doc?.["rdf:RDF"]?.item ?? [];
  const list = Array.isArray(raw) ? raw : [raw];
  const items = [];
  let skipped = 0;
  for (const e of list) {
    if (!e || typeof e !== "object") { skipped++; continue; }
    const url = text(e.link).trim();
    const guid = text(e.guid).trim() || url;
    const title = text(e.title).trim().slice(0, 1000);
    if (!guid || !title || !/^https?:\/\//.test(url) || url.length > 2048 || guid.length > 2048) { skipped++; continue; }
    const t = Date.parse(text(e.pubDate) || text(e.published) || text(e.updated) || "");
    const publishedAt = Number.isFinite(t) ? Math.floor(t / 1000) : fetchedAtSec;
    const desc = text(e["content:encoded"]) || text(e.description) || text(e.summary) || text(e.content);
    const content = desc ? desc.slice(0, 20000) : null;
    const summaryText = plainText(desc).slice(0, 1000);
    const image = mediaUrl(e) || firstImg(desc);
    items.push({
      guid,
      title,
      url,
      summary: summaryText || null,
      content,
      image: image && /^https?:\/\//.test(image) ? image : null,
      published_at: publishedAt,
    });
  }
  return { items, skipped };
}

// 分批 POST：每批 ≤200 条且整个 POST 体 ≤200000 字节（中文按 UTF-8 实测字节数）。
// 任一批非 2xx 即抛错（调用方记为新路失败）。返回各批 accepted/inserted 合计。
export async function postBatches(sourceKey, items, token, { url = INGEST_URL, timeoutMs = POST_TIMEOUT_MS } = {}) {
  let accepted = 0, inserted = 0, duplicate = 0, droppedOld = 0, batches = 0;
  let chunk = [];
  const flush = async () => {
    if (!chunk.length) return;
    const body = JSON.stringify({ site: "yarr", source_key: sourceKey, items: chunk });
    const r = await fetch(url, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const txt = await r.text().catch(() => "");
    if (!r.ok) throw new Error("ingest HTTP " + r.status); // 不回显响应体，免得把内容带进日志
    let j = {};
    try { j = JSON.parse(txt); } catch { /* ignore */ }
    accepted += j.accepted ?? chunk.length;
    inserted += j.inserted ?? 0;
    duplicate += j.duplicate ?? 0;
    droppedOld += j.dropped_old ?? 0;
    batches++;
    chunk = [];
  };
  for (const it of items) {
    const next = [...chunk, it];
    const bytes = Buffer.byteLength(JSON.stringify({ site: "yarr", source_key: sourceKey, items: next }));
    if (chunk.length && (next.length > MAX_ITEMS_PER_BATCH || bytes > MAX_BATCH_BYTES)) await flush();
    chunk.push(it);
  }
  await flush();
  return { batches, accepted, inserted, duplicate, droppedOld };
}

// ---------- 无变化跳过 / 增量解析 / 失败隔离（2026-12-15） ----------

// etag / last-modified 来自 HTTP 头，只收可打印 ASCII（HTTP 头字段本来就该是这样），去掉引号/空白/控制字符，
// 免得调用方哪天把外部字符串直接拼进请求头；不合规当没有。
function cleanHeaderValue(v, max) {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\r\n\0]/g, "").trim();
  if (!s || s.length > max || !/^[\x20-\x7e]+$/.test(s)) return null;
  return s;
}

// 状态文件：{ "<feed>": { etag, lastmod, hash } }，每源约 200 字节，几十个源也就几 KB。
// cache 丢失 / 文件不存在 / 内容坏 / JSON 坏了 / 环境变量没给 → 当成空状态（= 全量跑一趟自愈），绝不报错。
// 返回 { state, existed }。
export function loadState(path) {
  if (!path) return { state: {}, existed: false };
  let obj;
  try { obj = JSON.parse(readFileSync(path, "utf8")); } catch { return { state: {}, existed: false }; }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { state: {}, existed: false };
  const state = {};
  for (const [feed, e] of Object.entries(obj)) {
    if (!e || typeof e !== "object") continue;
    const s = {};
    const etag = cleanHeaderValue(e.etag, 200);
    const lastmod = cleanHeaderValue(e.lastmod, 64);
    if (etag) s.etag = etag;
    if (lastmod) s.lastmod = lastmod;
    if (typeof e.hash === "string" && /^[0-9a-f]{64}$/.test(e.hash)) s.hash = e.hash;
    if (Object.keys(s).length) state[feed] = s;
  }
  return { state, existed: true };
}

// 写状态文件（先建父目录，再写临时文件再 rename；失败只返回 false，绝不让整趟报错）。
export function saveState(path, state) {
  if (!path) return false;
  try {
    const dir = dirname(path);
    if (dir && dir !== ".") mkdirSync(dir, { recursive: true }); // 父目录不存在（Actions cache miss 首跑）时先建
    const tmp = path + ".tmp";
    writeFileSync(tmp, JSON.stringify(state) + "\n");
    renameSync(tmp, path);
    return true;
  } catch { return false; }
}

export function sha256(s) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

// 抓一个源。hdr（上趟存下的 etag/lastmod）存在时带 If-None-Match / If-Modified-Since。
// 返回：{ notModified: true } | { notModified: false, status, xml, etag, lastmod }（2xx 带正文）。
// 非 2xx、网络错、超时都抛错；5xx / 408 / 429 / 网络错重试一次（4xx 其它不重试，和原来一样）。
export async function fetchFeed(url, { ua, hdr, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const headers = { "user-agent": ua, accept: ACCEPT };
  if (hdr?.etag) headers["if-none-match"] = hdr.etag;
  if (hdr?.lastmod) headers["if-modified-since"] = hdr.lastmod;
  const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
  for (let a = 1; a <= 2; a++) {
    let r;
    try {
      r = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      // 网络错 / 超时：重试一次，第二次再抛
      if (a === 2) throw e;
      await sleep(3000);
      continue;
    }
    if (r.status === 304) { try { await r.body?.cancel(); } catch { /* ignore */ } return { notModified: true }; }
    if (r.ok) {
      return {
        notModified: false,
        status: r.status,
        xml: await r.text(),
        etag: cleanHeaderValue(r.headers.get("etag"), 200),
        lastmod: cleanHeaderValue(r.headers.get("last-modified"), 64),
      };
    }
    try { await r.body?.cancel(); } catch { /* ignore */ }
    // 5xx / 408 / 429 重试一次；其余 4xx 直接抛
    if (r.status >= 500 || r.status === 408 || r.status === 429) {
      if (a === 2) throw new Error("HTTP " + r.status);
      await sleep(3000);
      continue;
    }
    throw new Error("HTTP " + r.status);
  }
}

// 单源全流程（抓取 → 比对 → 解析 → POST）。永远不抛错、不打印内容/token，返回结果对象给调用方汇总：
//   { feed, status: "unchanged" | "changed" | "failed", reason, count, fetchedAt, ingest?, skipped, xmlSha?, etag?, lastmod? }
//   stateEntry: 状态文件里该源的上一趟记录 { etag, lastmod, hash }（没有就传 undefined）
//   prevHash:   调用方额外想比对的哈希（默认取 stateEntry.hash）
//   opts: { ua, token, ingestUrl?, fetchTimeoutMs?, postTimeoutMs?, nowSec?, log?,
//           xml?, xmlSha?, count? }（log 不传就不打逐源日志）
//   本地已生成好 XML 的调用方（bak 的 feeds_rss.mjs）传 opts.xml：跳过 HTTP 抓取/条件请求，直接对这份 XML 走哈希比对 → 解析 → POST。
// 判定顺序：304（跳过正文）→ 哈希相同（不解析、不 POST）→ 坏 XML → 解析 → POST。
// 状态更新：只有 changed（POST 成功）才给出 etag/lastmod/xmlSha 供调用方写回；其余情况调用方不动该源旧状态。
export async function ingestFeed({ feed, url, stateEntry, prevHash, opts = {} }) {
  const { ua, token, ingestUrl, fetchTimeoutMs, postTimeoutMs, nowSec, xml: givenXml } = opts;
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  const base = { feed, count: 0, fetchedAt: now };
  const prev = stateEntry || {};
  const wantHash = prevHash ?? prev.hash ?? null;
  const hdr = prev.etag || prev.lastmod ? { etag: prev.etag, lastmod: prev.lastmod } : undefined;

  // 1) 抓取（带条件请求）；opts.xml 给了就不抓
  let res;
  if (typeof givenXml === "string") {
    res = { notModified: false, xml: givenXml, etag: null, lastmod: null };
  } else {
    try {
      res = await fetchFeed(url, { ua, hdr, timeoutMs: fetchTimeoutMs || FETCH_TIMEOUT_MS });
    } catch (e) {
      const msg = String(e?.message || e).replace(/https?:\/\/\S+/g, "").replace(/Bearer\s+\S+/gi, "").slice(0, 80);
      log(`${feed} fetch fail ${msg}`);
      return { ...base, status: "failed", reason: "fetch fail" };
    }
    if (res.notModified) {
      log(`${feed} unchanged (304)`);
      return { ...base, status: "unchanged", reason: "304" };
    }
  }

  // 2) 内容哈希比对（覆盖"服务器不支持条件请求/每次 200 但内容没变"的情况；本地生成的 XML 也走这里）
  const xml = res.xml;
  const xmlSha = opts.xmlSha || sha256(xml);
  if (wantHash && wantHash === xmlSha) {
    log(`${feed} unchanged (hash same)`);
    return { ...base, status: "unchanged", reason: "hash same", xmlSha };
  }

  // 3) 结构门：必须是一个良构 XML 文档、根是 rss/feed/rdf:RDF、且至少 1 条 item/entry。
  //    不只看开头正则——多根拼接、截断、HTML 页也混了 item/entry 字样时解析器照样吐条目的，一律判坏。
  const count = opts.count ?? (xml.match(/<item[\s>]|<entry[\s>]/g) || []).length;
  const valid = XMLValidator.validate(xml);
  const badRoot = !/<(rss|feed|rdf:RDF)[\s>]/.test(xml);
  if (valid !== true || badRoot || !count) {
    log(`${feed} bad feed${badRoot ? "" : valid === true ? " (0 items)" : " (invalid xml)"}`);
    return { ...base, count, xmlSha, status: "failed", reason: badRoot || !count ? "bad feed" : "bad feed (invalid xml)" };
  }

  // 4) 解析。解析器对单根文档出错会抛；吐 0 条也当坏源（HTML 页里恰好有 <item> 的情况）。
  let items, skipped;
  try {
    ({ items, skipped } = parseRss(xml, now));
  } catch (e) {
    log(`${feed} parse fail ${String(e?.message || e).replace(/https?:\/\/\S+/g, "").slice(0, 60)}`);
    return { ...base, count, xmlSha, status: "failed" };
  }
  if (!items.length) {
    log(`${feed} bad feed (no parsable items)`);
    return { ...base, count, xmlSha, status: "failed", reason: "bad feed (no parsable items)" };
  }

  // 5) POST。source_key 用 feed 名去掉 "ext-" 前缀（feeds-pub 的 ext-<key> → <key>；bak 的 4horlover 原样）。
  try {
    const sourceKey = feed.replace(/^ext-/, "");
    const r = await postBatches(sourceKey, items, token, { url: ingestUrl ?? INGEST_URL, timeoutMs: postTimeoutMs || POST_TIMEOUT_MS });
    log(`${feed} changed | ${count} items | ingest ${r.accepted} accepted/ ${r.inserted} inserted/ ${r.duplicate} dup/ ${r.droppedOld} dropped-old in ${r.batches} batch(es)` + (skipped ? `, ${skipped} skipped` : ""));
    return { ...base, count, xmlSha, etag: res.etag || null, lastmod: res.lastmod || null, skipped, status: "changed", ingest: r };
  } catch (e) {
    const msg = String(e?.message || e).replace(/https?:\/\/\S+/g, "").replace(/Bearer\s+\S+/gi, "").slice(0, 120);
    log(`${feed} ingest fail ${msg}`);
    return { ...base, count, xmlSha, status: "failed", reason: "ingest fail" };
  }
}

// 把一次 ingestFeed 的结果写回状态表（原地改 state）。只有 changed 才更新；其余保留旧值（失败下趟还会重试）。
export function commitState(state, r) {
  if (!r || r.status !== "changed") return state;
  const prev = state[r.feed] || {};
  state[r.feed] = { etag: r.etag || prev.etag || null, lastmod: r.lastmod || prev.lastmod || null, hash: r.xmlSha };
  return state;
}

// 整趟汇总（日志计数 + exit 码）：
//  - 0 个源 → exit 1（0/0 假成功）
//  - 全部源失败 → exit 1
//  - 部分失败 → exit 0（日志里标明 partial）
//  - 其余（含全部 unchanged）→ exit 0
// results: ingestFeed() 的返回数组；total: 配置的源数（= results.length，显式传入便于测 0 源）。
export function summarize(total, results) {
  const r = Array.isArray(results) ? results : [];
  const unchanged = r.filter((x) => x.status === "unchanged").length;
  const changed = r.filter((x) => x.status === "changed").length;
  const failed = r.filter((x) => x.status === "failed").length;
  const posts = r.reduce((n, x) => n + (x.ingest?.batches || 0), 0);
  const skipped = r.reduce((n, x) => n + (x.status === "changed" ? x.skipped || 0 : 0), 0);
  const n = total ?? r.length;
  let code, verdict;
  if (!n) { code = 1; verdict = "no sources"; }
  else if (failed === n) { code = 1; verdict = "all failed"; }
  else if (failed > 0) { code = 0; verdict = "partial (some sources failed, rest ok)"; }
  else { code = 0; verdict = "ok"; }
  const line = `${verdict}: ${changed + unchanged}/${n} ok (changed=${changed} unchanged=${unchanged} skipped-unchanged=${unchanged} failed=${failed}) | posts=${posts} | items skipped=${skipped} | exit=${code}`;
  return { total: n, unchanged, changed, failed, posts, skipped, code, verdict, line };
}
