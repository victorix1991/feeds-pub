#!/usr/bin/env node
// tvbox-freshness：probe 新鲜度 + fastly/raw tvbox.json 一致性巡检（只读，不写仓内文件）。
// 用法（CI）:
//   node tvbox/check-freshness.mjs --probe tvbox/probe.json --raw tvbox.json \
//     --fastly https://fastly.jsdelivr.net/gh/victorix1991/feeds-pub@main/tvbox.json
// 本地自检（不联网）：--raw/--fastly 可传本地文件路径，--now 可固定当前时间，--retry-delay 可缩短重试等待。
// 退出码：0 = 全部绿；1 = 任一红（stale / at 缺失或非法 / 拉取非 200 / 重试后 sha 仍不一致）。
import fs from "node:fs";
import crypto from "node:crypto";

const DEFAULT_MAX_AGE_H = 8;        // 探针 4 班/天（间隔 6h），8h = 漏一班多
const DEFAULT_RETRY_DELAY_S = 60;   // CDN 传播等一次
const FETCH_TIMEOUT_MS = 30000;

function parseArgs(argv) {
  const a = { probe: "tvbox/probe.json", raw: null, fastly: null, now: null,
              maxAgeH: DEFAULT_MAX_AGE_H, retryDelayS: DEFAULT_RETRY_DELAY_S };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--probe") { a.probe = v; i++; }
    else if (k === "--raw") { a.raw = v; i++; }
    else if (k === "--fastly") { a.fastly = v; i++; }
    else if (k === "--now") { a.now = v; i++; }
    else if (k === "--max-age-h") { a.maxAgeH = Number(v); i++; }
    else if (k === "--retry-delay") { a.retryDelayS = Number(v); i++; }
    else { console.error(`unknown arg: ${k}`); process.exit(2); }
  }
  return a;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isHttp(u) {
  return /^https?:\/\//i.test(u);
}

// 读本地文件或 URL；返回 { ok, status, buf }，永不抛（失败交给调用方报红）。
async function load(src) {
  if (!isHttp(src)) {
    try {
      return { ok: true, status: 200, buf: fs.readFileSync(src) };
    } catch (e) {
      return { ok: false, status: 0, buf: null, err: e.code || String(e) };
    }
  }
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
    const r = await fetch(src, { signal: ctl.signal, headers: { "Cache-Control": "no-cache" } });
    clearTimeout(t);
    if (r.status !== 200) {
      return { ok: false, status: r.status, buf: null, err: `HTTP ${r.status}` };
    }
    const buf = Buffer.from(await r.arrayBuffer());
    return { ok: true, status: 200, buf };
  } catch (e) {
    return { ok: false, status: 0, buf: null, err: (e && e.name === "AbortError") ? "timeout" : String(e && e.message || e) };
  }
}

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

const ann = (level, msg) => console.log(`::${level}::${msg}`);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const nowMs = args.now ? Date.parse(args.now) : Date.now();
  const reds = [];

  // ---- 1) probe.json 新鲜度 ----
  let probeAt = null;
  let ageH = null;
  let probeRaw = null;
  try {
    probeRaw = fs.readFileSync(args.probe, "utf8");
  } catch (e) {
    reds.push(`probe.json 读取失败: ${e.code || e}`);
    ann("error", `probe.json 读取失败: ${e.code || e}`);
  }
  if (probeRaw !== null) {
    let at = null;
    try {
      const j = JSON.parse(probeRaw);
      at = j && j.at;
    } catch (e) {
      reds.push(`probe.json 解析失败: ${e.message}`);
      ann("error", `probe.json 解析失败: ${e.message}`);
    }
    if (probeRaw !== null && probeAt === null && !reds.some((r) => r.startsWith("probe.json 解析失败"))) {
      if (typeof at !== "string" || at.trim() === "") {
        reds.push(`probe.json 顶层 at 缺失 (got ${JSON.stringify(at)})`);
        ann("error", `probe.json 顶层 at 缺失 (got ${JSON.stringify(at)})`);
      } else if (Number.isNaN(Date.parse(at)) || !/^\d{4}-\d{2}-\d{2}T/.test(at)) {
        reds.push(`probe.json 顶层 at 不是合法 ISO 时间: ${JSON.stringify(at)}`);
        ann("error", `probe.json 顶层 at 不是合法 ISO 时间: ${JSON.stringify(at)}`);
      } else {
        probeAt = at;
        ageH = (nowMs - Date.parse(at)) / 3600000;
        if (ageH > args.maxAgeH) {
          reds.push(`probe 陈旧: age_hours=${ageH.toFixed(2)} > ${args.maxAgeH}h`);
          ann("error", `probe 陈旧: probe_at=${probeAt} age_hours=${ageH.toFixed(2)} > ${args.maxAgeH}h（探针可能停推）`);
        } else if (ageH < -1) {
          reds.push(`probe_at 在未来: age_hours=${ageH.toFixed(2)}`);
          ann("error", `probe_at 在未来: probe_at=${probeAt} age_hours=${ageH.toFixed(2)}`);
        }
      }
    }
  }

  // ---- 2) fastly vs raw sha256 一致性（不一致等 retry-delay 后重试一次） ----
  if (!args.raw || !args.fastly) {
    reds.push("未指定 --raw / --fastly，跳过一致性比对");
    ann("error", "未指定 --raw / --fastly，跳过一致性比对");
  }
  let rawSha = "";
  let fastlySha = "";
  if (args.raw && args.fastly) {
    const raw = await load(args.raw);
    if (!raw.ok) {
      reds.push(`raw tvbox.json 拉取失败: ${raw.err} (src=${args.raw})`);
      ann("error", `raw tvbox.json 拉取失败: ${raw.err} (src=${args.raw})`);
    } else {
      rawSha = sha256(raw.buf);
    }
    let f = await load(args.fastly);
    if (!f.ok) {
      reds.push(`fastly tvbox.json 拉取失败: ${f.err} (src=${args.fastly})`);
      ann("error", `fastly tvbox.json 拉取失败: ${f.err} (src=${args.fastly})`);
    } else {
      fastlySha = sha256(f.buf);
    }
    if (raw.ok && f.ok && rawSha !== fastlySha) {
      console.log(`mismatch: raw=${rawSha.slice(0, 12)} fastly=${fastlySha.slice(0, 12)}; retry after ${args.retryDelayS}s`);
      await sleep(args.retryDelayS);
      f = await load(args.fastly);
      if (!f.ok) {
        reds.push(`fastly tvbox.json 重试拉取失败: ${f.err} (src=${args.fastly})`);
        ann("error", `fastly tvbox.json 重试拉取失败: ${f.err} (src=${args.fastly})`);
        fastlySha = "";
      } else {
        fastlySha = sha256(f.buf);
      }
    }
    if (raw.ok && f.ok && rawSha !== fastlySha) {
      reds.push(`fastly/raw sha256 不一致（重试后）: raw=${rawSha.slice(0, 12)} fastly=${fastlySha.slice(0, 12)}`);
      ann("error", `fastly/raw sha256 不一致（重试后）: raw=${rawSha.slice(0, 12)} fastly=${fastlySha.slice(0, 12)}`);
    }
  }

  // ---- summary ----
  const summary = [
    `probe_at=${probeAt ?? "MISSING"}`,
    `age_hours=${ageH === null ? "NA" : ageH.toFixed(2)}`,
    `raw_sha=${rawSha ? rawSha.slice(0, 12) : "NA"}`,
    `fastly_sha=${fastlySha ? fastlySha.slice(0, 12) : "NA"}`,
    `result=${reds.length ? "RED" : "GREEN"}`,
  ];
  const out = summary.join(" ");
  console.log(out);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      "### tvbox-freshness\n\n| key | value |\n|---|---|\n" +
      `| probe_at | ${probeAt ?? "MISSING"} |\n| age_hours | ${ageH === null ? "NA" : ageH.toFixed(2)} |\n` +
      `| raw_sha (前 12) | ${rawSha ? rawSha.slice(0, 12) : "NA"} |\n| fastly_sha (前 12) | ${fastlySha ? fastlySha.slice(0, 12) : "NA"} |\n` +
      `| result | ${reds.length ? "RED" : "GREEN"} |\n\n` +
      (reds.length ? reds.map((r) => `- ${r}`).join("\n") + "\n" : ""));
  }
  if (reds.length) {
    console.error(`FAIL: ${reds.length} issue(s)`);
    process.exit(1);
  }
  console.log("OK: probe fresh + fastly/raw sha256 match");
}

main().catch((e) => { console.error(String(e && e.stack || e)); process.exit(1); });
