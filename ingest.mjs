// Shared RSS -> core-ingest helper (阶段 3 双写，D-030).
// 只做两件事：解析 RSS/Atom 条目，分批 POST 到 core-ingest。不碰旧路，不含密钥。
// INGEST_URL 是阶段 3 定死的采集入口（ingest.63372321.xyz 已绑 core-ingest），见阶段 3 草案第四节。
import { XMLParser } from "fast-xml-parser";

export const INGEST_URL = "https://ingest.63372321.xyz/v1/ingest/batches";
const MAX_ITEMS_PER_BATCH = 200;
const MAX_BATCH_BYTES = 200000; // 任务上限；服务端上限 262144，取更严的 200000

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
export async function postBatches(sourceKey, items, token) {
  let accepted = 0, inserted = 0, duplicate = 0, droppedOld = 0, batches = 0;
  let chunk = [];
  const flush = async () => {
    if (!chunk.length) return;
    const body = JSON.stringify({ site: "yarr", source_key: sourceKey, items: chunk });
    const r = await fetch(INGEST_URL, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      signal: AbortSignal.timeout(30000),
    });
    const txt = await r.text().catch(() => "");
    if (!r.ok) throw new Error("ingest HTTP " + r.status + " " + txt.slice(0, 200));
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
