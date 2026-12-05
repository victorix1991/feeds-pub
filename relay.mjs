// Fetch public RSS feeds, push each one unchanged to the signed legacy endpoint
// (双写期旧路，PUSH_URL/PUSH_KEY 不变），and push parsed items to core-ingest (新路，D-030).
// 源定义只认 sources.yaml（一处真相）；nea-news 不走这里，它有自己的 nea-news.yml。
// 两路 try/catch 独立：旧路失败只记日志不影响新路；新路失败则本趟判失败（exit 1）。
// Endpoint URL and keys come from repository secrets. Logs print counts only; no feed content is committed.
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { parseRss, postBatches } from "./ingest.mjs";

// 只够解析本仓 sources.yaml 的扁平格式（"- source_key: x" + 缩进 "key: value"），不用再引一个 yaml 依赖。
function parseSourcesYaml(text) {
  const sources = [];
  let cur = null;
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("#") || !line.trim()) continue;
    const head = line.match(/^\s*-\s+source_key:\s*(.+?)\s*$/);
    if (head) {
      cur = { source_key: head[1].replace(/^['"]|['"]$/g, "") };
      sources.push(cur);
      continue;
    }
    if (cur) {
      const kv = line.match(/^\s+([a-z_]+):\s*(.+?)\s*$/);
      if (kv) {
        const v = kv[2].replace(/^['"]|['"]$/g, "");
        cur[kv[1]] = kv[1] === "max_items" ? parseInt(v, 10) : v;
      }
    }
  }
  return sources;
}

const SOURCES = parseSourcesYaml(readFileSync(new URL("./sources.yaml", import.meta.url), "utf8"))
  .filter((s) => s.source_key && s.source_key !== "nea-news" && s.feed_url);
if (!SOURCES.length) { console.log("no sources in sources.yaml"); process.exit(1); } // 空源绝不能算成功（0/0 假成功）
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const URL_ = process.env.PUSH_URL, KEY = process.env.PUSH_KEY;
const TOKEN = process.env.YARR_INGEST_TOKEN;
if (!URL_ || !KEY || !TOKEN) { console.log("missing config"); process.exit(1); }
const key = Buffer.from(KEY, "base64");
async function get(u) {
  for (let a = 1; a <= 2; a++) {
    try {
      const r = await fetch(u, { headers: { "user-agent": UA, accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*" }, signal: AbortSignal.timeout(25000) });
      if (r.ok) return await r.text();
      if (r.status < 500) throw new Error("HTTP " + r.status);
    } catch (e) { if (a === 2) throw e; }
    await new Promise((s) => setTimeout(s, 3000));
  }
}
async function push(feed, xml) {
  const body = Buffer.from(JSON.stringify({ feed, xml, raw: true }));
  const ts = Math.floor(Date.now() / 1000);
  const bh = crypto.createHash("sha256").update(body).digest("hex");
  const path = new URL(URL_).pathname;
  const sig = crypto.createHmac("sha256", key).update(ts + "|" + path + "|" + bh).digest("hex");
  const r = await fetch(URL_, { method: "POST", body, headers: { "content-type": "application/json", "user-agent": UA, "x-push-ts": String(ts), "x-push-sig": sig }, signal: AbortSignal.timeout(30000) });
  return r.status;
}
let ok = 0, n = 0;
for (const src of SOURCES) {
  const feed = "ext-" + src.source_key; // 旧路 feed 名保持 ext- 前缀不变
  n++;
  let xml;
  try {
    xml = await get(src.feed_url);
  } catch (e) {
    console.log(feed, "fetch fail", String(e.message || e).replace(/https?:\/\/\S+/g, "").slice(0, 60));
    continue;
  }
  const count = (xml.match(/<item[\s>]|<entry[\s>]/g) || []).length;
  if (!/<(rss|feed|rdf:RDF)[\s>]/.test(xml) || !count) { console.log(feed, "bad feed"); continue; }
  // 旧路：失败只记日志，不影响新路。
  let oldSt = null;
  try { oldSt = await push(feed, xml); } catch (e) { console.log(feed, "legacy push error", String(e.message || e).slice(0, 60)); }
  // 新路：失败记为本源失败。
  let newNote = "";
  try {
    const fetchedAt = Math.floor(Date.now() / 1000);
    const { items, skipped } = parseRss(xml, fetchedAt);
    const res = await postBatches(src.source_key, items, TOKEN);
    newNote = `ingest ${res.accepted} accepted/${res.inserted} inserted/${res.duplicate} dup in ${res.batches} batch(es)` + (skipped ? `, ${skipped} skipped` : "");
    ok++;
  } catch (e) {
    newNote = "ingest fail " + String(e.message || e).slice(0, 120);
  }
  console.log(feed, count, "items, legacy push", oldSt === 200 ? "ok" : "fail " + oldSt, "|", newNote);
}
console.log(`${ok}/${n} feeds ok (new road)`);
process.exit(ok === n ? 0 : 1);
