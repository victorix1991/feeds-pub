// NEA 新闻：读 lumen 已发布的公开 RSS（https://rss.xlat.kdns.fr/nea-news.xml），解析后推 core-ingest。
// 不访问能源局网站，不新增任何访问；lumen 本身不动。阶段 7 nea-web 上线后只改 sources.yaml 里的 URL。
// 失败即 exit 1（每小时 :30 还会再跑）。
import { readFileSync } from "node:fs";
import { parseRss, postBatches } from "./ingest.mjs";

const TOKEN = process.env.YARR_INGEST_TOKEN;
if (!TOKEN) { console.log("missing config"); process.exit(1); }
const yaml = readFileSync(new URL("./sources.yaml", import.meta.url), "utf8");
const block = yaml.split(/^\s*-\s+source_key:\s*nea-news\s*$/m)[1] || "";
const url = (block.match(/^\s+feed_url:\s*(.+?)\s*$/m) || [])[1];
if (!url) { console.log("nea-news feed_url missing in sources.yaml"); process.exit(1); }
const r = await fetch(url, { headers: { accept: "application/rss+xml, application/xml, text/xml, */*" }, signal: AbortSignal.timeout(25000) });
if (!r.ok) { console.log("nea-news fetch HTTP", r.status); process.exit(1); }
const xml = await r.text();
const { items, skipped } = parseRss(xml, Math.floor(Date.now() / 1000));
if (!items.length) { console.log("nea-news no items parsed"); process.exit(1); }
try {
  const res = await postBatches("nea-news", items, TOKEN);
  console.log(`nea-news ${items.length} items, ingest ${res.accepted} accepted/${res.inserted} inserted/${res.duplicate} dup in ${res.batches} batch(es)` + (skipped ? `, ${skipped} skipped` : ""));
} catch (e) {
  console.log("nea-news ingest fail", String(e.message || e).slice(0, 200));
  process.exit(1);
}
