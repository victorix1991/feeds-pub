#!/usr/bin/env node
// tvbox purge 可观测 + 多端点回读校验（node，零依赖）。
//
// 用法（CI，tvbox-asm.yml 调用一步）:
//   node tvbox/purge-verify.mjs --changed "tvbox.json tvbox-asm/CM_BJ.m3u" --local tvbox.json
//
// 行为：
//   A) purge：对 --changed 中的 tvbox.json / tvbox-asm/CM_BJ.m3u / tvbox-asm/CM_JS.m3u 逐个
//      GET https://purge.jsdelivr.net/gh/<repo>@main/<file>，解析 JSON，逐行 log file/status/throttled
//      （及响应里有的 id/timestamp）。HTTP 非 200 / 非 JSON / status!=finished / throttled=true
//      → ::warning:: 明示该文件。purge 失败不 exit 非 0（构建不因 purge 红，告警归 freshness 回差）。
//   B) --changed 不含 tvbox.json → log 跳过回读、exit 0。
//      含 tvbox.json → 约 150s 内多次（0/20/40/70/110/150s，环境变量 PV_WAIT_PLAN 可覆盖）GET fastly
//      tvbox.json 比本地 sha256；每次 log sha 前 12 / Age / X-Cache / X-Served-By。一致 → OK exit 0。
//   C) 首轮 purge tvbox.json 为 finished 且未 throttled、约 70s 仍不一致 → 只再 purge 一次 tvbox.json
//      （log 明示二次 purge 及 status/throttled），继续回读到时限；首轮 throttled 不重试
//      （防烧限额），log 明示等缓存过期/freshness 回差兜底。
//   D) 到时限仍不一致 → 依次读 cdn / gcore / testingcf 各一次（仅诊断，判定只认 fastly 长期地址），
//      log 每端 sha 前 12 / Age / X-Cache / 与本地是否一致；发 ::warning:: 汇总；
//      写 GITHUB_STEP_SUMMARY 表（若环境变量存在）；exit 1。
//
// 可覆盖（自检用，默认真地址）:
//   PV_PURGE_BASE      默认 https://purge.jsdelivr.net
//   PV_FASTLY_BASE     默认 https://fastly.jsdelivr.net
//   PV_DIAG_BASES      默认 https://cdn.jsdelivr.net,https://gcore.jsdelivr.net,https://testingcf.jsdelivr.net
//                      （基址裸主机名无 scheme 时自动补 https://；已带 http:// 或 https:// 的原样用）
//   PV_REPO            默认 victorix1991/feeds-pub（路径 gh/<repo>@main/<file>）
//   PV_WAIT_PLAN       默认 "0,20,40,70,110,150"（秒；相对首次回读时刻的等待点）
//   PV_TIME_SCALE      时间倍率（自检用，默认 1）：等待与“~70s”判定阈值同时按倍率缩放（如 0.005 → 70s 阈→ 0.35s）
//   PV_TIMEOUT_MS     单次 HTTP 超时，默认 30000
// 调试开关（不联网、只打印解析后的 URL 后 exit 0，自检用）:
//   --print-urls      按当前环境变量打印生成的 purge/fastly/diag URL（每行一条）
// 退出码：0 = 一致 或 已跳过回读；1 = 到时限 fastly 仍不一致；2 = 参数错。
import fs from "node:fs";
import crypto from "node:crypto";

const DEFAULT_PURGE_BASE = "https://purge.jsdelivr.net";
const DEFAULT_FASTLY_BASE = "https://fastly.jsdelivr.net";
const DEFAULT_DIAG_BASES = ["https://cdn.jsdelivr.net", "https://gcore.jsdelivr.net", "https://testingcf.jsdelivr.net"];
const DEFAULT_REPO = "victorix1991/feeds-pub";
const DEFAULT_WAIT_PLAN = [0, 20, 40, 70, 110, 150]; // 约 150s，间隔递增
const DEFAULT_TIMEOUT_MS = 30000;
const RETRY_PURGE_AT_S = 70; // 首轮 purge 后 ~70s 仍不一致 → 允许二次 purge 一次
const PURGE_FILES = new Set(["tvbox.json", "tvbox-asm/CM_BJ.m3u", "tvbox-asm/CM_JS.m3u"]);
const LOCAL_TVBOX = "tvbox.json";

function parseArgs(argv) {
  const a = { changed: "", local: "tvbox.json", printUrls: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--changed") { a.changed = v === undefined ? "" : String(v); i++; }
    else if (k === "--local") { a.local = v === undefined ? "" : String(v); i++; }
    else if (k === "--print-urls") { a.printUrls = true; }
    else { console.error(`unknown arg: ${k}`); process.exit(2); }
  }
  return a;
}

function env(name, dflt) {
  const v = process.env[name];
  return (typeof v === "string" && v.trim() !== "") ? v.trim() : dflt;
}

function parsePlan(raw) {
  const parts = String(raw).split(",").map((s) => Number(s.trim()));
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return DEFAULT_WAIT_PLAN.slice();
  }
  return parts;
}

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const short = (h) => (h ? String(h).slice(0, 12) : "-");
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const ann = (level, msg) => console.log(`::${level}::${msg}`);
const stripSlash = (s) => String(s).replace(/\/+$/, "");
// 基址归一化：已带 http:// 或 https:// 的原样用（去尾部斜杠）；裸主机名（无 scheme）自动补 https://。
const normalizeBase = (s) => {
  const t = String(s).trim();
  return /^https?:\/\//i.test(t) ? stripSlash(t) : `https://${stripSlash(t)}`;
};
// 按配置拼出各端点 URL（purge/fastly 各一条、diag 每条基址一条）；主流程与 --print-urls 共用同一拼法。
function buildUrls(purgeBase, fastlyBase, diagBases, repo) {
  const fileUrl = (base, file) => `${normalizeBase(base)}/gh/${repo}@main/${file}`;
  return {
    purge: (file) => fileUrl(purgeBase, file),
    readback: (file) => fileUrl(fastlyBase, file),
    diag: diagBases.map((b) => ({ base: normalizeBase(b), url: fileUrl(b, LOCAL_TVBOX) })),
  };
}

async function httpGet(url, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { "Cache-Control": "no-cache" } });
    const buf = Buffer.from(await r.arrayBuffer());
    const headers = {};
    for (const k of ["age", "x-cache", "x-served-by"]) {
      const v = r.headers.get(k);
      if (v !== null) headers[k] = v;
    }
    return { ok: true, status: r.status, buf, headers };
  } catch (e) {
    return { ok: false, status: 0, buf: null, headers: {}, err: (e && e.name === "AbortError") ? "timeout" : String((e && e.message) || e) };
  } finally {
    clearTimeout(t);
  }
}

// 一次 purge GET：解析 JSON，log 并返回结构化结果（永不抛）。
async function purgeOne(base, repo, file, timeoutMs, label) {
  const url = `${normalizeBase(base)}/gh/${repo}@main/${file}`;
  const r = await httpGet(url, timeoutMs);
  const out = { file, url, httpStatus: r.status, ok: false, status: null, throttled: null, id: null, timestamp: null, err: null, raw: null };
  let json = null;
  if (!r.ok) {
    out.err = r.err || "fetch failed";
  } else if (r.status !== 200) {
    out.err = `HTTP ${r.status}`;
    out.raw = r.buf.toString("utf8").slice(0, 500);
  } else {
    try {
      json = JSON.parse(r.buf.toString("utf8"));
    } catch (e) {
      out.err = `non-JSON response (${e.message})`;
      out.raw = r.buf.toString("utf8").slice(0, 500);
    }
    if (json !== null) {
      out.status = json.status === undefined ? null : json.status;
      out.throttled = json.throttled === undefined ? null : json.throttled;
      out.id = json.id === undefined ? null : json.id;
      out.timestamp = json.timestamp === undefined ? null : json.timestamp;
      out.ok = out.httpStatus === 200 && out.status === "finished" && out.throttled !== true;
    }
  }
  const extra = [];
  if (out.id !== null) extra.push(`id=${out.id}`);
  if (out.timestamp !== null) extra.push(`timestamp=${out.timestamp}`);
  console.log(`purge${label ? " " + label : ""} file=${file} http=${out.httpStatus} status=${out.status} throttled=${out.throttled}${extra.length ? " " + extra.join(" ") : ""}`);
  if (!out.ok) {
    let why;
    if (out.err) why = out.err;
    else if (out.throttled === true) why = "throttled=true（purge 限额约 50 分钟重置；fastly 缓存将自行过期，告警归 freshness 回差）";
    else if (out.status !== "finished") why = `status=${JSON.stringify(out.status)} != "finished"`;
    else why = "unknown purge failure";
    out.why = why;
    ann("warning", `purge 未成功: file=${file} ${why}`);
  }
  return out;
}

// 一次回读：GET base 下的 tvbox.json，与本地 sha256 比。永不抛。
async function readTvbox(base, repo, localHash, timeoutMs) {
  const url = `${normalizeBase(base)}/gh/${repo}@main/${LOCAL_TVBOX}`;
  const r = await httpGet(url, timeoutMs);
  const res = { base, url, httpStatus: r.status, ok: false, sha: null, match: false, age: r.headers.age ?? null, xCache: r.headers["x-cache"] ?? null, xServedBy: r.headers["x-served-by"] ?? null, err: null };
  if (!r.ok) { res.err = r.err || "fetch failed"; return res; }
  if (r.status !== 200) { res.err = `HTTP ${r.status}`; return res; }
  res.sha = sha256(r.buf);
  res.match = res.sha === localHash;
  res.ok = true;
  return res;
}

const fmtRead = (r) => `http=${r.httpStatus} sha=${short(r.sha)} age=${r.age} xcache=${r.xCache} servedby=${r.xServedBy} match=${r.match}${r.err ? " err=" + r.err : ""}`;

function appendSummary(lines) {
  const f = process.env.GITHUB_STEP_SUMMARY;
  if (!f) return false;
  try {
    fs.appendFileSync(f, lines.join("\n") + "\n");
    return true;
  } catch (e) {
    console.log(`summary write failed: ${e.code || e}`);
    return false;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const purgeBase = normalizeBase(env("PV_PURGE_BASE", DEFAULT_PURGE_BASE));
  const fastlyBase = normalizeBase(env("PV_FASTLY_BASE", DEFAULT_FASTLY_BASE));
  const diagBases = env("PV_DIAG_BASES", DEFAULT_DIAG_BASES.join(",")).split(",").map((s) => s.trim()).filter(Boolean).map(normalizeBase);
  const repo = env("PV_REPO", DEFAULT_REPO);
  const plan = parsePlan(env("PV_WAIT_PLAN", DEFAULT_WAIT_PLAN.join(",")));
  const timeoutMs = Number(env("PV_TIMEOUT_MS", String(DEFAULT_TIMEOUT_MS))) || DEFAULT_TIMEOUT_MS;
  const timeScale = Number(env("PV_TIME_SCALE", "1"));
  const retryAtS = RETRY_PURGE_AT_S * (Number.isFinite(timeScale) && timeScale > 0 ? timeScale : 1);

  if (args.printUrls) {
    // 只打印按当前环境变量构造出的 URL（不联网），自检用来断言默认/覆盖基址都拼出合法 URL。
    const urls = buildUrls(purgeBase, fastlyBase, diagBases, repo);
    console.log(`url purge ${urls.purge(LOCAL_TVBOX)}`);
    console.log(`url fastly ${urls.readback(LOCAL_TVBOX)}`);
    for (const d of urls.diag) console.log(`url diag ${d.url}`);
    process.exit(0);
  }

  const changed = String(args.changed || "").split(/\s+/).filter(Boolean);
  const targets = changed.filter((f) => PURGE_FILES.has(f));
  console.log(`changed=[${changed.join(" ")}] purge_targets=[${targets.join(" ")}] plan=[${plan.join(",")}]s scale=${timeScale} retry_purge_at=${retryAtS}s`);

  // ---- A) 逐文件 purge ----
  const purgeResults = [];
  let firstTvboxPurge = null;
  for (const f of targets) {
    const pr = await purgeOne(purgeBase, repo, f, timeoutMs, "");
    purgeResults.push(pr);
    if (f === LOCAL_TVBOX) firstTvboxPurge = pr;
  }

  // ---- B) changed 不含 tvbox.json → 跳过回读 ----
  if (!changed.includes(LOCAL_TVBOX)) {
    console.log(`skip readback: changed 不含 ${LOCAL_TVBOX}`);
    appendSummary(["## tvbox purge", "", "| file | http | status | throttled |", "|---|---|---|---|",
      ...purgeResults.map((p) => `| ${p.file} | ${p.httpStatus} | ${p.status} | ${p.throttled} |`),
      "", `skipped readback: changed 不含 \`${LOCAL_TVBOX}\``]);
    process.exit(0);
  }

  // ---- 本地 tvbox.json sha256 ----
  let localHash = null;
  try {
    localHash = sha256(fs.readFileSync(args.local));
  } catch (e) {
    ann("warning", `本地 ${args.local} 读取失败: ${e.code || e}`);
    console.error(`cannot read local file: ${args.local}`);
    process.exit(1);
  }
  console.log(`local ${args.local} sha=${short(localHash)} (${localHash})`);

  // ---- C) 回读循环 ----
  const t0 = Date.now();
  const tries = [];
  let matched = null;
  let retryPurge = null;
  let retryTried = false;
  const firstPurgeOk = !!(firstTvboxPurge && firstTvboxPurge.ok);
  if (firstTvboxPurge && firstTvboxPurge.throttled === true) {
    console.log(`first purge throttled → 不重试（防烧限额）；等 fastly 缓存过期 / freshness 回差兜底`);
  }
  for (let i = 0; i < plan.length; i++) {
    const targetS = plan[i] * (Number.isFinite(timeScale) && timeScale > 0 ? timeScale : 1);
    const elapsedS = (Date.now() - t0) / 1000;
    const waitS = Math.max(0, targetS - elapsedS);
    if (waitS > 0) await sleepMs(waitS * 1000);
    // 首轮 purge finished 且未 throttled、~70s 仍不一致 → 只再 purge 一次（在 70s 这一轮回读之前，因回读结果决定）
    if (!retryTried && firstPurgeOk && targetS >= RETRY_PURGE_AT_S * (Number.isFinite(timeScale) && timeScale > 0 ? timeScale : 1) && tries.length > 0 && tries.every((t) => !t.match)) {
      retryTried = true;
      console.log(`still mismatched at ~${Math.round((Date.now() - t0) / 1000)}s → 二次 purge ${LOCAL_TVBOX}（仅一次）`);
      retryPurge = await purgeOne(purgeBase, repo, LOCAL_TVBOX, timeoutMs, "(retry)");
    }
    const r = await readTvbox(fastlyBase, repo, localHash, timeoutMs);
    r.tryIndex = i;
    r.atS = Math.round((Date.now() - t0) / 1000);
    tries.push(r);
    console.log(`readback[${i}] t=${r.atS}s fastly tvbox.json ${fmtRead(r)}`);
    if (r.match) { matched = r; break; }
  }

  if (matched) {
    console.log(`OK: fastly tvbox.json sha256 matches local (${short(localHash)}) at try ${matched.tryIndex} t=${matched.atS}s after ${tries.length} readback(s)`);
    appendSummary(["## tvbox purge / readback", "", "| file | http | status | throttled |", "|---|---|---|---|",
      ...purgeResults.map((p) => `| ${p.file} | ${p.httpStatus} | ${p.status} | ${p.throttled} |`),
      ...(retryPurge ? [`| ${retryPurge.file} (retry) | ${retryPurge.httpStatus} | ${retryPurge.status} | ${retryPurge.throttled} |`] : []),
      "", `readback: **OK** fastly sha \`${short(localHash)}\` matched at try ${matched.tryIndex} (t=${matched.atS}s, ${tries.length} readback(s))`]);
    process.exit(0);
  }

  // ---- D) 到时限仍不一致 → 多端点对照诊断 ----
  console.log(`MISMATCH: fastly tvbox.json != local after ${tries.length} readback(s) over ~${Math.round((Date.now() - t0) / 1000)}s`);
  const diag = [];
  for (const b of diagBases) {
    const r = await readTvbox(b, repo, localHash, timeoutMs);
    diag.push(r);
    console.log(`diag ${b} tvbox.json ${fmtRead(r)}`);
  }
  const lastFastly = tries[tries.length - 1];
  const diagOld = diag.filter((d) => !d.match).map((d) => `${d.base} ${d.ok ? short(d.sha) : "err:" + d.err}`);
  const diagNew = diag.filter((d) => d.match).map((d) => d.base);
  const warnMsg = `fastly tvbox.json 旧: sha=${short(lastFastly.sha)} (local sha=${short(localHash)}), age=${lastFastly.age}, xcache=${lastFastly.xCache}；其余端点新: [${diagNew.join(", ") || "无"}]；其余端点旧/失败: [${diagOld.join(", ") || "无"}]`;
  ann("warning", `purge readback MISMATCH: ${warnMsg}`);

  const summary = [];
  summary.push("## tvbox purge / readback: MISMATCH", "");
  summary.push("| file | http | status | throttled |", "|---|---|---|---|");
  for (const p of purgeResults) summary.push(`| ${p.file} | ${p.httpStatus} | ${p.status} | ${p.throttled} |`);
  if (retryPurge) summary.push(`| ${retryPurge.file} (retry) | ${retryPurge.httpStatus} | ${retryPurge.status} | ${retryPurge.throttled} |`);
  summary.push("", `local \`${args.local}\` sha256 = \`${localHash}\``, "");
  summary.push("### fastly readback", "", "| try | t(s) | http | sha12 | age | x-cache | x-served-by | match |", "|---|---|---|---|---|---|---|---|");
  for (const t of tries) summary.push(`| ${t.tryIndex} | ${t.atS} | ${t.httpStatus} | ${short(t.sha)} | ${t.age} | ${t.xCache} | ${t.xServedBy} | ${t.match} |`);
  summary.push("", "### 多端点对照（仅诊断；判定只认 fastly 长期地址）", "", "| endpoint | http | sha12 | age | x-cache | vs local |", "|---|---|---|---|---|---|");
  for (const d of diag) summary.push(`| ${d.base} | ${d.httpStatus} | ${short(d.sha)} | ${d.age} | ${d.xCache} | ${d.match ? "新(一致)" : (d.ok ? "旧(不一致)" : "失败 " + d.err)} |`);
  summary.push("", `**fastly 旧**；其余端点新: ${diagNew.join(", ") || "无"}；其余端点旧/失败: ${diagOld.join(", ") || "无"}`, "");
  appendSummary(summary);
  process.exit(1);
}

main().catch((e) => {
  console.error(`purge-verify fatal: ${(e && e.stack) || e}`);
  process.exit(1);
});
