// Fetch public RSS feeds and push parsed items to core-ingest（阶段 3 第 5 步起只走新路，旧 yarr /_push/put 已停）。
// 源定义只认 sources.yaml（一处真相）；nea-news 不走这里，它有自己的 nea-news.yml。
// 事件触发不变：本脚本由 relay.yml 的 workflow_dispatch（dispatcher 每小时/每 2 小时派发）驱动，班次只作兜底对账；无 KV 推送。
// 2026-12-15 起（zc2-yarr-parse）：
//   无变化跳过 / 增量解析：每源状态（etag / last-modified / XML sha256）存 Actions cache 里的状态文件（YARR_STATE_PATH）。
//     抓取带上趟的 If-None-Match / If-Modified-Since；304 或 XML 哈希与上趟相同 → 本趟不解析、不 POST，日志标 unchanged；
//     其余源标 changed 照常解析入库。cache 丢失 = 状态为空 → 全部源按 changed 全量跑一趟自愈，不报错。
//   失败隔离：单源抓取失败 / XML 坏 / 解析失败 / ingest 失败只记日志跳过该源，其它源照常；全部源失败或 0 个源才 exit 1，
//     部分失败 exit 0 但汇总标明 partial。只有 changed（POST 成功）的源才更新自己的状态。
// Ingest token comes from repository secrets. Logs print counts only; no feed content is committed.
import { readFileSync } from "node:fs";
import { ingestFeed, loadState, saveState, commitState, summarize } from "./ingest.mjs";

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
const TOKEN = process.env.YARR_INGEST_TOKEN;
if (!TOKEN) { console.log("missing config"); process.exit(1); }

// 状态文件路径：relay.yml 里 actions/cache 恢复/保存的那个文件。未设置 → 不读写状态 = 每趟全量（不报错）。
const STATE_PATH = process.env.YARR_STATE_PATH || "";
const { state, existed } = loadState(STATE_PATH);
if (STATE_PATH) console.log("state:", existed ? `restored (${Object.keys(state).length} sources)` : "absent (cache miss -> full run, self-heal)");

const results = [];
for (const src of SOURCES) {
  const feed = "ext-" + src.source_key;
  const r = await ingestFeed({
    feed,
    url: src.feed_url,
    stateEntry: state[feed],
    opts: { ua: UA, token: TOKEN, log: (m) => console.log(m) },
  });
  results.push(r);
  commitState(state, r);
}

const sum = summarize(SOURCES.length, results);
console.log("/ feeds", sum.line);
if (STATE_PATH) console.log("state save:", saveState(STATE_PATH, state) ? "ok" : "failed (ignored)");
process.exit(sum.code);
