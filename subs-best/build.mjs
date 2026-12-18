#!/usr/bin/env node
// subs-best/build.mjs — 从 api.4ce.cn/api/bestCFIP（cf.vvhan.com 源，每 15 分钟更新）挑出 5 条最优 CF IP，
// 写到 subs-best/best.json，供订阅端 / jsDelivr 读取。
//
// 规则（每个标签各取 1 个）：
//   line 标签 → 输出 label：CT→电信 CU→联通 CM→移动 ALL→多线 IPV6→IPv6
//   - loss 必须 == 0（有不丢包的就不选丢包的；loss 缺失/非数值视作不合格）
//   - speed 数值越大越好；speed 并列时 latency 越小越好；再并列取源里先出现的
//   - 只收 Cloudflare 网段：CT/CU/CM/ALL 只收合法 IPv4 且落在 CF 网段；IPV6 只收合法 IPv6 地址
//     （2a06:98c1::/32 等；不限制必须是 CF 段，但必须是合法 IPv6）
//   - 某标签一个合格候选都没有 → 整体失败（退出非 0），不写文件，保留上一版
//
// 输出 best.json：
//   { "fetchedAt": "<本次拉源时间 ISO8601 UTC>",
//     "items": [ { "label": "电信", "ip": "…", "speed": 48.71, "latency": 44.55, "updatedAt": "2026-12-18T08:53:32+08:00" }, … ] }
//   items 固定顺序：电信 / 联通 / 移动 / 多线 / IPv6。
//   fetchedAt 是"本次抓取时间"，不参与"内容是否变化"的判断；内容没变就不重写文件，保持原 fetchedAt。
//
// 用法：
//   node subs-best/build.mjs                 # 拉源 → 写 subs-best/best.json；内容没变则不重写（退出 0，打印 changed=false）
//   node subs-best/build.mjs --source <file|url>   # 指定源（自检用本地样本）
//   node subs-best/build.mjs --out <path>          # 指定输出（默认 <repo>/subs-best/best.json）
//   node subs-best/build.mjs --check              # 只校验不写（配合 --source 做干跑）
//
// 退出码：0 = 成功（changed true/false 都可能）；非 0 = 拉源失败 / 解析失败 / 缺标签 / 写文件失败。
// 失败时绝不改动已有 best.json（先写临时文件再 rename，原子替换）。

import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { isIP } from "node:net";

export const SOURCE_URL = "https://api.4ce.cn/api/bestCFIP";
export const FETCH_TIMEOUT_MS = 20_000;
export const FETCH_RETRIES = 3;

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OUT = resolve(HERE, "best.json");

// 源 line → 输出 label，顺序即输出顺序
export const LABELS = [
  ["CT", "电信"],
  ["CU", "联通"],
  ["CM", "移动"],
  ["ALL", "多线"],
  ["IPV6", "IPv6"],
];

// Cloudflare 公布的 IPv4 网段（https://www.cloudflare.com/ips-v4/）
export const CF_V4_CIDRS = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];

function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

const CF_V4_RANGES = CF_V4_CIDRS.map((cidr) => {
  const [base, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr);
  const baseInt = ipv4ToInt(base);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { base: (baseInt & mask) >>> 0, mask };
});

export function isIPv4(ip) {
  return typeof ip === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ipv4ToInt(ip) !== null;
}

export function isCFv4(ip) {
  if (!isIPv4(ip)) return false;
  const n = ipv4ToInt(ip);
  return CF_V4_RANGES.some(({ base, mask }) => (n & mask) >>> 0 === base >>> 0);
}

// 合法 IPv6：node 的 isIP 返回 6（会拒绝 IPv4-mapped 之外的杂形如 `1::2::3`、`gggg::1`、带 4 段点分的错误写法）
// 另外拒绝 IPv4-mapped（::ffff:a.b.c.d）与 node 能接受但带 zone id 的形状，避免输出里混进非纯 IPv6 文本
export function isIPv6(ip) {
  if (typeof ip !== "string" || isIP(ip) !== 6) return false;
  const lower = ip.toLowerCase();
  if (lower.includes("%") || lower.includes(".")) return false; // zone id / IPv4-mapped
  return true;
}

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

// 从源 JSON 里挑出 5 条。抛错 = 源数据不可用（让 CLI 非 0 退出、保留上一版）。
export function buildBest(source) {
  if (!source || typeof source !== "object") throw new Error("source is not a JSON object");
  if (source.success !== true) throw new Error(`source success=${JSON.stringify(source.success)}`);
  const data = source.data;
  if (!data || typeof data !== "object") throw new Error("source.data missing");
  const items = data.items;
  if (!Array.isArray(items)) throw new Error("source.data.items is not an array");
  if (items.length === 0) throw new Error("source.data.items is empty");

  const byLine = new Map(LABELS.map(([line]) => [line, []]));
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const line = typeof raw.line === "string" ? raw.line.trim().toUpperCase() : "";
    if (!byLine.has(line)) continue; // 未知标签忽略
    byLine.get(line).push(raw);
  }

  const picked = [];
  for (const [line, label] of LABELS) {
    const cands = byLine.get(line);
    const valid = [];
    for (const it of cands) {
      const ip = typeof it.ip === "string" ? it.ip.trim() : "";
      if (line === "IPV6") {
        if (!isIPv6(ip)) continue;
      } else if (!isCFv4(ip)) {
        continue; // CT/CU/CM/ALL（v4 标签）只收 CF 网段的合法 IPv4
      }
      if (!isFiniteNumber(it.speed) || !isFiniteNumber(it.latency)) continue;
      if (it.speed < 0 || it.latency < 0) continue;
      // loss 必须 == 0：缺失 / null / 非数值 / 非 0 一律不合格（宁可缺，不选不丢包存疑的）
      if (it.loss !== 0) continue;
      valid.push(it);
    }
    if (valid.length === 0) {
      throw new Error(`no eligible candidate for label ${line} (raw=${cands.length})`);
    }
    // speed 降序，latency 升序；sort 稳定，完全并列时保留源顺序
    valid.sort((a, b) => b.speed - a.speed || a.latency - b.latency);
    const best = valid[0];
    picked.push({
      label,
      ip: best.ip.trim(),
      speed: best.speed,
      latency: best.latency,
      updatedAt: typeof best.checkedAt === "string" && best.checkedAt ? best.checkedAt
        : (typeof data.updatedAt === "string" && data.updatedAt ? data.updatedAt : null),
    });
  }
  return picked;
}

// "内容" 指纹：只含 5 条的 label/ip/speed/latency/updatedAt；不含 fetchedAt，也不含其它字段。
// 旧文件坏掉/不存在 → null（视为内容变了，需要重写）。
export function contentOf(bestJsonText) {
  let doc;
  try {
    doc = JSON.parse(bestJsonText);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.items)) return null;
  return JSON.stringify(doc.items);
}

export function render(doc) {
  return JSON.stringify(doc, null, 2) + "\n";
}

// 读源：URL 或本地文件（--source）。失败重试 FETCH_RETRIES 次，全部失败抛错。
export async function loadSource(spec, { fetchImpl = fetch, retries = FETCH_RETRIES, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const isUrl = /^https?:\/\//i.test(spec);
  if (!isUrl) {
    const text = await readFile(spec, "utf8");
    return JSON.parse(text);
  }
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(spec, {
        headers: { "accept": "application/json", "user-agent": "feeds-pub-subs-best" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw new Error(`fetch ${spec} failed after ${retries} attempts: ${lastErr?.message ?? lastErr}`);
}

// 核心流程（自检可直接调用，注入 fetch / 输出路径 / 时钟）
// 返回 { changed: boolean, doc, reason }
export async function run({ source = SOURCE_URL, out = DEFAULT_OUT, check = false, now = () => new Date(), ...rest } = {}) {
  const src = await loadSource(source, rest); // 抛错 → 调用方非 0 退出，不碰 out
  const items = buildBest(src); // 抛错 → 同上
  const doc = { fetchedAt: now().toISOString(), items };

  let oldText = null;
  try {
    oldText = await readFile(out, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const oldContent = oldText === null ? null : contentOf(oldText);
  const newContent = JSON.stringify(items);
  const changed = oldContent !== newContent;

  if (check) return { changed, doc, reason: "check-only" };
  if (!changed) return { changed: false, doc, reason: "content unchanged; file left as is" };

  await mkdir(dirname(out), { recursive: true });
  const tmp = `${out}.tmp-${process.pid}`;
  await writeFile(tmp, render(doc), "utf8");
  await rename(tmp, out);
  return { changed: true, doc, reason: oldText === null ? "created" : (oldContent === null ? "old file unparseable; rewritten" : "content changed") };
}

function parseArgs(argv) {
  const opts = { source: SOURCE_URL, out: DEFAULT_OUT, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--source") opts.source = argv[++i];
    else if (a === "--out") opts.out = resolve(argv[++i]);
    else if (a === "--check") opts.check = true;
    else if (a === "--help" || a === "-h") {
      console.log("usage: node subs-best/build.mjs [--source <url|file>] [--out <path>] [--check]");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const r = await run(opts);
    const summary = r.doc.items.map((x) => `${x.label}=${x.ip} speed=${x.speed} lat=${x.latency}`).join(" | ");
    console.log(JSON.stringify({ changed: r.changed, reason: r.reason, out: opts.out, fetchedAt: r.doc.fetchedAt }));
    console.log(summary);
    if (process.env.GITHUB_OUTPUT) {
      const { appendFileSync } = await import("node:fs");
      appendFileSync(process.env.GITHUB_OUTPUT, `changed=${r.changed}\n`);
    }
  } catch (err) {
    console.error(`subs-best: ${err?.message ?? err}`);
    process.exit(1);
  }
}
