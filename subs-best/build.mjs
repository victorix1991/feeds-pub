#!/usr/bin/env node
// subs-best/build.mjs — 从 api.4ce.cn/api/bestCFIP（cf.vvhan.com 源，每 15 分钟更新）挑出 3 条最优 CF IP，
// 写到 subs-best/best.json，供订阅端 / jsDelivr 读取。
//
// 规则（每个标签各取 1 个）：
//   line 标签 → 输出 label：CT→电信 CU→联通 CM→移动（多线/IPv6 已于 2026-12-20 去掉）
//   - 候选只做合法性校验（不看 loss，不要求 Cloudflare 网段）：
//     · IP 必须是合法公网 IP；IPV6 标签只收公网 IPv6，其余标签只收公网 IPv4
//       （拒私网 / 保留 / 回环 / 链路本地 / 多播 / 未指定等非公网地址）
//     · speed、latency 必须是有限非负数（拒 NaN / Infinity / 负数 / 非数字）
//   - loss 字段不参与筛选
//   - 某标签一个合格候选都没有 → 整体失败（退出非 0），不写文件，保留上一版
//
// S1：第二候选源 + colo 分档（2026-12-20）
//   1) best-cf-ips top200（LancelotRar/best-cf-ips，best-cf-ip-scanned-top200.txt，格式 `ip:443#CC flag`，
//      注释行以 # 开头；前段 SG 段、后段 US 段）只取 US 标记段的 IPv4，并入 **多线(ALL)** 候选池。
//      这些候选没有标签归属，不进 电信/联通/移动/IPv6 四个标签池。
//      它们没有源里的 speed/latency：用 colo.json 实测 latency 换算 speed（见下），没有 colo 则 speed=0，
//      latency 用 colo 实测值；两者都没有 → latency=Infinity（排最后），不会被选中，只占位。
//      重复 IP（同标签池内已出现过的）由去重逻辑只留先出现的（vvhan 优先）。
//      该源失败（拉取/解析/没有 US 段）只记 warnings，不拖垮 vvhan。
//   2) colo.json（subs-best/colo.json，由 S2 单的 N1 国内测点产出，S1 只读）：
//      {
//        "updatedAt": "<ISO8601 时间>",
//        "ips": {
//          "<ip>": { "colo": "LAX", "latency": 123.4 }
//        }
//      }
//      · updatedAt 必须能解析成时间且距本次运行 < 12h（COLO_MAX_AGE_MS），否则视为过期 → 退回纯 speed
//      · ips 可以是对象 {ip: {colo, latency}}，也可以是数组 [{ip, colo, latency}]
//      · colo 是 3 字母机场代码，大小写不敏感；latency 是毫秒数（有限非负）
//      · 文件不存在 / 过期 / 解析失败 / 字段不合法 → 一律退回纯 speed 规则，绝不失败
//   3) 分档（仅当 colo 可用）：
//      第一档 美西：LAX / SJC / SEA / PDX
//      第二档 美中：DFW / DEN
//      第三档 其它（含没有 colo 数据的 IP）
//      档内排序：speed 大者胜，speed 并列 latency 小者胜，再并列源顺序先出现者；每标签只取第一档里出现的最优先档位的 1 个。
//      于是第一档里哪怕 speed 为 0 的候选也胜过第三档 speed 高的候选。
//   4) colo 不可用（缺失/过期/坏）→ 现行纯 speed 规则（speed 最大，并列 latency 小，再并列源先出现）。
//
// 输出 best.json：
//   { "fetchedAt": "<本次拉源时间 ISO8601 UTC>",
//     "items": [ { "label": "电信", "ip": "…", "speed": 48.71, "latency": 44.55, "updatedAt": "2026-12-18T08:53:32+08:00" }, … ] }
//   items 固定顺序：电信 / 联通 / 移动。
//   fetchedAt 是"本次抓取时间"，不参与"内容是否变化"的判断；内容没变就不重写文件，保持原 fetchedAt。
//
// 用法：
//   node subs-best/build.mjs                 # 拉源 → 写 subs-best/best.json；内容没变则不重写（退出 0，打印 changed=false）
//   node subs-best/build.mjs --source <file|url>   # 指定 vvhan 源（自检用本地样本）
//   node subs-best/build.mjs --merge-source <file|url>  # 指定 best-cf-ips top200 源（默认 MERGE_SOURCE_URL）
//   node subs-best/build.mjs --colo <file>         # 指定 colo.json（默认 <repo>/subs-best/colo.json）
//   node subs-best/build.mjs --out <path>          # 指定输出（默认 <repo>/subs-best/best.json）
//   node subs-best/build.mjs --check              # 只校验不写（配合 --source 做干跑）
//
// 退出码：0 = 成功（changed true/false 都可能）；非 0 = 拉源失败 / 解析失败 / 缺标签 / 写文件失败。
// 失败时绝不改动已有 best.json（先写临时文件再 rename，原子替换）。
// best-cf-ips 源失败 / colo.json 缺失或过期或坏 → 不算失败，只在 stderr 打一行告警。

import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { isIP } from "node:net";

export const SOURCE_URL = "https://api.4ce.cn/api/bestCFIP";
export const MERGE_SOURCE_URL = "https://raw.githubusercontent.com/LancelotRar/best-cf-ips/main/best-cf-ip-scanned-top200.txt";
export const FETCH_TIMEOUT_MS = 20_000;
export const FETCH_RETRIES = 3;
// colo.json 过期阈值：updatedAt 距本次运行超过 12h 视为过期（退回纯 speed）
export const COLO_MAX_AGE_MS = 12 * 60 * 60 * 1000;
// colo 分档（仅当 colo 可用时生效）
export const TIERS = [
  ["LAX", "SJC", "SEA", "PDX"], // 第一档：美西
  ["DFW", "DEN"],                 // 第二档：美中
  // 其余（含没有 colo 的）归第三档
];
export const TIER_NAMES = ["west", "central", "other"];
// E2 端到端评分（2026-12-20）：scores.json 由 N1 探针每 15 分钟产出，超 20 分钟视为过期退回 colo 分档
export const SCORES_MAX_AGE_MS = 20 * 60 * 1000;
// 明显绕路 colo（欧洲）：采样全部落这些 colo 的候选硬滤（全被滤时不滤，保可用）
export const DETOUR_COLOS = new Set(["FRA","AMS","CDG","LHR","MAD","MXP","WAW","VIE","PRG","BRU","ZRH","CPH","ARN","HEL","DUB","LIS","ATH","OTP","BUD","SOF","ZAG","RIX","TLL","VNO","KEF","OSL"]);
// 回差：挑战者须连续 2 轮胜出现节点 15% 或 100ms 以上才换
export const HYSTERESIS_WINS = 2;
export const HYSTERESIS_RATIO = 0.85;
export const HYSTERESIS_MS = 100;

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OUT = resolve(HERE, "best.json");
export const DEFAULT_COLO = resolve(HERE, "colo.json");
export const DEFAULT_SCORES = resolve(HERE, "scores.json");

// 源 line → 输出 label，顺序即输出顺序
export const LABELS = [
  ["CT", "电信"],
  ["CU", "联通"],
  ["CM", "移动"],
];

// 非公网（私网 / 保留 / 回环 / 链路本地 / 多播 / 未指定 / 文档 / 基准测试 / CGNAT / 广播）IPv4 网段。
// 只做"是不是可路由的公网地址"判断，不再要求落在 Cloudflare 网段。
const NON_PUBLIC_V4_CIDRS = [
  "0.0.0.0/8",         // 未指定 / 本网络
  "10.0.0.0/8",        // 私网
  "100.64.0.0/10",     // CGNAT（共享地址空间）
  "127.0.0.0/8",       // 回环
  "169.254.0.0/16",    // 链路本地
  "172.16.0.0/12",     // 私网
  "192.0.0.0/24",      // IETF 协议分配
  "192.0.2.0/24",      // 文档 TEST-NET-1
  "192.88.99.0/24",    // 6to4 中继（已废弃）
  "192.168.0.0/16",    // 私网
  "198.18.0.0/15",     // 基准测试
  "198.51.100.0/24",   // 文档 TEST-NET-2
  "203.0.113.0/24",    // 文档 TEST-NET-3
  "224.0.0.0/4",       // 多播
  "240.0.0.0/4",       // 保留（含 255.255.255.255 广播）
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

const NON_PUBLIC_V4_RANGES = NON_PUBLIC_V4_CIDRS.map((cidr) => {
  const [base, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr);
  const baseInt = ipv4ToInt(base);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { base: (baseInt & mask) >>> 0, mask };
});

export function isIPv4(ip) {
  return typeof ip === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ipv4ToInt(ip) !== null;
}

// 合法公网 IPv4：语法合法且不落在任何非公网网段
export function isPublicIPv4(ip) {
  if (!isIPv4(ip)) return false;
  const n = ipv4ToInt(ip);
  return !NON_PUBLIC_V4_RANGES.some(({ base, mask }) => ((n & mask) >>> 0) === (base >>> 0));
}

// 合法 IPv6：node 的 isIP 返回 6（会拒绝 IPv4-mapped 之外的杂形如 `1::2::3`、`gggg::1`、带 4 段点分的错误写法）
// 另外拒绝 IPv4-mapped（::ffff:a.b.c.d）与 node 能接受但带 zone id 的形状，避免输出里混进非纯 IPv6 文本
export function isIPv6(ip) {
  if (typeof ip !== "string" || isIP(ip) !== 6) return false;
  const lower = ip.toLowerCase();
  if (lower.includes("%") || lower.includes(".")) return false; // zone id / IPv4-mapped
  return true;
}

// 展开 IPv6 文本为 16 字节（输入需已通过 isIPv6 校验）
function ipv6ToBytes(ip) {
  const [head, tail] = ip.split("::");
  const parse = (s) => (s ? s.split(":").map((g) => parseInt(g, 16)) : []);
  const h = parse(head);
  const t = tail === undefined ? [] : parse(tail);
  const fill = 8 - h.length - t.length;
  const groups = tail === undefined ? h : [...h, ...Array(fill).fill(0), ...t];
  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => {
    bytes[i * 2] = (g >> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}

// 非公网（未指定 / 回环 / 链路本地 / 唯一本地 fc00::/7 / 多播 / 文档 / 6to4 中继等）IPv6 网段与字节前缀
const NON_PUBLIC_V6_PREFIXES = [
  { bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], len: 128 }, // ::
  { bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01], len: 128 }, // ::1 回环
  { bytes: [0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], len: 8 },   // ff00::/8 多播
  { bytes: [0xfe, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], len: 10 },  // fe80::/10 链路本地
  { bytes: [0xfc, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], len: 7 },   // fc00::/7 唯一本地
  { bytes: [0x20, 0x01, 0x0d, 0xb8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], len: 32 },  // 2001:db8::/32 文档
  { bytes: [0x20, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], len: 32 },  // 2001::/32 Teredo
  { bytes: [0x20, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], len: 16 },  // 2002::/16 6to4
];

function matchPrefixBytes(bytes, prefix) {
  const full = Math.floor(prefix.len / 8);
  const rem = prefix.len % 8;
  for (let i = 0; i < full; i++) {
    if (bytes[i] !== prefix.bytes[i]) return false;
  }
  if (rem > 0) {
    const mask = (0xff << (8 - rem)) & 0xff;
    if ((bytes[full] & mask) !== (prefix.bytes[full] & mask)) return false;
  }
  return true;
}

// 合法公网 IPv6：语法合法且不落在任何非公网网段
export function isPublicIPv6(ip) {
  if (!isIPv6(ip)) return false;
  const bytes = ipv6ToBytes(ip.toLowerCase());
  return !NON_PUBLIC_V6_PREFIXES.some((p) => matchPrefixBytes(bytes, p));
}

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

// ---- colo.json 解析（S1 只读） ----
// 返回 { ok: true, data: Map<ip, { colo: "LAX", latency: 123.4|null }> } 或 { ok: false, reason }
// 任何异常都只返回 { ok: false }，调用方退回纯 speed，绝不抛错。
export function parseColo(text, nowMs) {
  let doc;
  try {
    doc = typeof text === "string" ? JSON.parse(text) : text;
  } catch {
    return { ok: false, reason: "colo.json parse error" };
  }
  if (!doc || typeof doc !== "object") return { ok: false, reason: "colo.json not an object" };
  const t = Date.parse(doc.updatedAt);
  if (!Number.isFinite(t)) return { ok: false, reason: "colo.json updatedAt missing/invalid" };
  const age = nowMs - t;
  if (age > COLO_MAX_AGE_MS) return { ok: false, reason: `colo.json stale (age ${Math.round(age / 60000)}min > 12h)` };
  const out = new Map();
  const raw = doc.ips ?? doc.data?.ips;
  const entries = Array.isArray(raw)
    ? raw.map((x) => [x?.ip, x])
    : (raw && typeof raw === "object" ? Object.entries(raw) : []);
  for (const [ip, v] of entries) {
    if (typeof ip !== "string" || !ip.trim() || !v || typeof v !== "object") continue;
    const colo = typeof v.colo === "string" ? v.colo.trim().toUpperCase() : "";
    if (!/^[A-Z]{3}$/.test(colo)) continue;
    const latency = isFiniteNumber(v.latency) && v.latency >= 0 ? v.latency : null;
    out.set(ip.trim(), { colo, latency });
  }
  return { ok: true, data: out, updatedAt: doc.updatedAt };
}

// 读 colo.json：文件不存在 / 读失败 / 解析失败 / 过期 → { ok: false }，绝不抛。
export async function loadColo(coloPath, nowMs) {
  if (!coloPath) return { ok: false, reason: "no colo path" };
  let text;
  try {
    text = await readFile(coloPath, "utf8");
  } catch (err) {
    return { ok: false, reason: err?.code === "ENOENT" ? "colo.json not found" : `colo.json read error: ${err?.message ?? err}` };
  }
  return parseColo(text, nowMs);
}

// ---- scores.json 解析（E2 只读） ----
// 返回 { ok:true, data: Map<ip,{score,colo:[..],line}> } 或 { ok:false, reason }，绝不抛。
export function parseScores(text, nowMs) {
  let doc;
  try { doc = typeof text === "string" ? JSON.parse(text) : text; } catch { return { ok:false, reason:"scores.json parse error" }; }
  if (!doc || typeof doc !== "object") return { ok:false, reason:"scores.json not an object" };
  const t = Date.parse(doc.updatedAt);
  if (!Number.isFinite(t)) return { ok:false, reason:"scores.json updatedAt missing/invalid" };
  const age = nowMs - t;
  if (age > SCORES_MAX_AGE_MS) return { ok:false, reason:`scores.json stale (age ${Math.round(age/60000)}min > 20min)` };
  if (age < -5*60*1000) return { ok:false, reason:"scores.json updatedAt in future" };
  const out = new Map();
  const raw = doc.ips;
  const entries = Array.isArray(raw) ? raw.map(x=>[x?.ip,x]) : (raw && typeof raw==="object" ? Object.entries(raw) : []);
  for (const [ip,v] of entries) {
    if (typeof ip!=="string" || !v || typeof v!=="object") continue;
    if (!isFiniteNumber(v.score) || v.score < 0) continue;
    const colo = Array.isArray(v.colo) ? v.colo.filter(c=>typeof c==="string").map(c=>c.trim().toUpperCase()) : (typeof v.colo==="string" ? [v.colo.trim().toUpperCase()] : []);
    out.set(ip.trim(), { score:v.score, colo, line: typeof v.line==="string"?v.line.trim().toUpperCase():null });
  }
  if (out.size===0) return { ok:false, reason:"scores.json no valid entries" };
  return { ok:true, data:out, updatedAt:doc.updatedAt };
}
export async function loadScores(scoresPath, nowMs) {
  if (!scoresPath) return { ok:false, reason:"no scores path" };
  let text;
  try { text = await readFile(scoresPath, "utf8"); }
  catch (err) { return { ok:false, reason: err?.code==="ENOENT" ? "scores.json not found" : `scores.json read error: ${err?.message ?? err}` }; }
  return parseScores(text, nowMs);
}
export function isDetour(coloArr) {
  return Array.isArray(coloArr) && coloArr.length>0 && coloArr.every(c=>DETOUR_COLOS.has(c));
}

// ---- colo 分档 ----
// 返回 0 / 1 / 2（第一档最优），没有 colo 或不在 TIERS 里 → 2（其它 = 第三档）
export function coloTier(colo) {
  if (typeof colo !== "string" || !colo) return TIERS.length;
  const c = colo.trim().toUpperCase();
  for (let i = 0; i < TIERS.length; i++) if (TIERS[i].includes(c)) return i;
  return TIERS.length;
}

// ---- best-cf-ips top200 解析 ----
// 格式（2026-12-20 只读核实 LancelotRar/best-cf-ips/main/best-cf-ip-scanned-top200.txt）：
//   `# 200 best cf ips scanned at 2026-12-20 09:16`（注释头）
//   `172.64.159.6:443#SG 🇸🇬`  （前段 SG 段）
//   `172.66.47.116:443#US 🇺🇸` （后段 US 段）
// 只取 US 标记段、合法公网 IPv4，去重保序；SG 段与其它国家代码一律排除。
// 格式里找不到 US 段 → 抛错（让调用方告警后只用 vvhan）。
export function parseBestCfIpsUs(text) {
  if (typeof text !== "string") throw new Error("best-cf-ips source is not text");
  const lines = text.split(/\r?\n/);
  const seen = new Set();
  const out = [];
  let us = 0;
  let sg = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue; // 注释 / 空行
    const m = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+#([A-Za-z]{2})(?:\s|$)/.exec(line);
    if (!m) continue; // 不认识的格式忽略
    const [, ip, ccRaw] = m;
    const cc = ccRaw.toUpperCase();
    if (cc === "SG") { sg++; continue; }
    if (cc !== "US") continue;
    us++;
    if (!isPublicIPv4(ip)) continue;
    if (seen.has(ip)) continue;
    seen.add(ip);
    out.push(ip);
  }
  if (us === 0) throw new Error(`best-cf-ips: no US section found (sg=${sg}, lines=${lines.length})`);
  return out;
}

// 拉 best-cf-ips 源（URL 或本地文件），返回原始文本。失败抛错（调用方只用 vvhan）。
export async function loadMergeSource(spec, { fetchImpl = fetch, retries = FETCH_RETRIES, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  if (!spec) throw new Error("merge source not configured");
  const isUrl = /^https?:\/\//i.test(spec);
  if (!isUrl) return await readFile(spec, "utf8");
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(spec, {
        headers: { "accept": "text/plain", "user-agent": "feeds-pub-subs-best" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw new Error(`fetch ${spec} failed after ${retries} attempts: ${lastErr?.message ?? lastErr}`);
}

// colo.json 的实测 latency 换算成 speed 的系数：speed(标称下载速度 MB/s) ∝ 100 / latency(ms)
// （取 100 只为量纲舒服：lat=50ms → speed=2；lat=100ms → speed=1；lat=200ms → speed=0.5）
// 无 colo latency 时 speed=0 参与档内排序，latency=Infinity 排最后。
const COLO_SPEED_CONST = 100;
function mergeSpeedOf(latency) {
  return isFiniteNumber(latency) && latency > 0 ? COLO_SPEED_CONST / latency : 0;
}

// 从源 JSON 里挑出 3 条。抛错 = 源数据不可用（让 CLI 非 0 退出、保留上一版）。
//   colo: parseColo/loadColo 的返回值；{ ok: true, data: Map<ip,{colo,latency}> } 则启用分档，否则纯 speed。
//   mergeIps: 已废弃（多线去掉后无候选池承接），保留参数兼容自检，传入也忽略。
//   notes: 可选数组，收集告警（不抛错）。
export function buildBest(source, { colo = null, scores = null, prevItems = [], prevState = {}, mergeIps = [], notes = [] } = {}) {
  if (!source || typeof source !== "object") throw new Error("source is not a JSON object");
  if (source.success !== true) throw new Error(`source success=${JSON.stringify(source.success)}`);
  const data = source.data;
  if (!data || typeof data !== "object") throw new Error("source.data missing");
  const items = data.items;
  if (!Array.isArray(items)) throw new Error("source.data.items is not an array");
  if (items.length === 0) throw new Error("source.data.items is empty");

  const coloMap = colo && colo.ok && colo.data instanceof Map ? colo.data : null;
  const tiering = coloMap !== null;
  const scoresMap = scores && scores.ok && scores.data instanceof Map ? scores.data : null;
  const prevByLabel = new Map((Array.isArray(prevItems)?prevItems:[]).map(x=>[x?.label,x]));
  const nextState = {};

  const byLine = new Map(LABELS.map(([line]) => [line, []]));
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const line = typeof raw.line === "string" ? raw.line.trim().toUpperCase() : "";
    if (!byLine.has(line)) continue; // 未知标签忽略
    byLine.get(line).push(raw);
  }

  // best-cf-ips US 段候选：无标签归属 → 只进 ALL(多线) 池；重复 IP（ALL 池里已有）由去重只留先出现的
  const mergeCands = [];
  if (Array.isArray(mergeIps) && mergeIps.length > 0) {
    const seen = new Set();
    for (const ip of mergeIps) {
      if (seen.has(ip)) continue;
      seen.add(ip);
      const c = coloMap ? coloMap.get(ip) : null;
      const latency = c && isFiniteNumber(c.latency) ? c.latency : null;
      mergeCands.push({
        ip,
        line: "ALL",
        speed: latency !== null ? mergeSpeedOf(latency) : 0,
        latency: latency !== null ? latency : Infinity,
        colo: c ? c.colo : null,
        merged: true,
        checkedAt: null,
      });
    }
  }

  const picked = [];
  for (const [line, label] of LABELS) {
    const cands = byLine.get(line);
    const pool = [];
    // vvhan 候选先入池（源顺序），best-cf-ips 只并入 ALL 池
    for (const it of cands) {
      const ip = typeof it.ip === "string" ? it.ip.trim() : "";
      if (line === "IPV6") {
        if (!isPublicIPv6(ip)) continue; // IPV6 标签只收合法公网 IPv6
      } else if (!isPublicIPv4(ip)) {
        continue; // CT/CU/CM/ALL（v4 标签）只收合法公网 IPv4（不再要求 CF 网段）
      }
      if (!isFiniteNumber(it.speed) || !isFiniteNumber(it.latency)) continue;
      if (it.speed < 0 || it.latency < 0) continue;
      // loss 不参与筛选：只要有 speed / latency 合格就进入排序
      const c = coloMap ? coloMap.get(ip) : null;
      pool.push({ ...it, ip, colo: c ? c.colo : null, merged: false });
    }
    if (line === "ALL") {
      const seen = new Set(pool.map((x) => x.ip));
      for (const m of mergeCands) {
        if (seen.has(m.ip)) continue; // 去重：vvhan 优先
        seen.add(m.ip);
        pool.push(m);
      }
    }
    if (pool.length === 0) {
      throw new Error(`no eligible candidate for label ${line} (raw=${cands.length})`);
    }
    const cmp = (a, b) => b.speed - a.speed || a.latency - b.latency; // 并列时 sort 稳定保留池顺序
    let best;
    // E2：scores 新鲜且本标签有已评分候选 → 端到端分排序（colo 只滤绕路）+ 回差
    const scored = scoresMap ? pool.filter(x=>scoresMap.has(x.ip)).map(x=>({...x, score:scoresMap.get(x.ip).score, scoreColo:scoresMap.get(x.ip).colo})) : [];
    if (scored.length > 0) {
      let cand = scored.filter(x=>!isDetour(x.scoreColo));
      if (cand.length===0) cand = scored; // 全绕路不硬滤，保可用
      cand.sort((a,b)=>a.score-b.score || cmp(a,b));
      const challenger = cand[0];
      const prev = prevByLabel.get(label);
      const prevScored = prev ? cand.find(x=>x.ip===prev.ip) : null;
      if (prevScored && challenger.ip !== prev.ip) {
        const margin = challenger.score < prevScored.score * HYSTERESIS_RATIO || (prevScored.score - challenger.score) > HYSTERESIS_MS;
        if (margin) {
          const st = (prevState && typeof prevState==="object") ? prevState[label] : null;
          const wins = (st && st.challenger===challenger.ip && isFiniteNumber(st.wins)) ? st.wins+1 : 1;
          if (wins >= HYSTERESIS_WINS) { best = challenger; }
          else { best = prevScored; nextState[label] = { challenger: challenger.ip, wins }; }
        } else best = prevScored; // 胜幅不够，保留现节点
      } else best = challenger;
    } else if (tiering) {
      // 分档：档位升序优先（第一档先），档内按 speed 最大、latency 最小
      pool.sort((a, b) => coloTier(a.colo) - coloTier(b.colo) || cmp(a, b));
      best = pool[0];
    } else {
      pool.sort(cmp); // 现行纯 speed 规则
      best = pool[0];
    }
    picked.push({
      label,
      ip: best.ip,
      speed: best.speed,
      latency: Number.isFinite(best.latency) ? best.latency : 0,
      updatedAt: typeof best.checkedAt === "string" && best.checkedAt ? best.checkedAt
        : (typeof data.updatedAt === "string" && data.updatedAt ? data.updatedAt : null),
    });
  }
  if (Array.isArray(notes)) {
    notes.push({ tiering, scoring: !!scoresMap, mergedUs: mergeCands.length, coloUpdatedAt: colo?.updatedAt ?? null, scoresUpdatedAt: scores?.updatedAt ?? null });
  }
  picked.state = nextState;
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
  return JSON.stringify({ items: doc.items, state: doc.state ?? {} });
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
// 返回 { changed: boolean, doc, reason, warnings }
// 失败语义：vvhan 源失败 / 无合格候选（含合并后） → 抛错，不碰 out（保上一版）。
// best-cf-ips 源失败 / 解析失败、colo.json 缺失 / 过期 / 坏 → 只记 warnings，退回只用 vvhan / 纯 speed。
export async function run({
  source = SOURCE_URL,
  mergeSource = MERGE_SOURCE_URL,
  colo: coloPath = DEFAULT_COLO,
  scores: scoresPath = DEFAULT_SCORES,
  out = DEFAULT_OUT,
  check = false,
  now = () => new Date(),
  ...rest
} = {}) {
  const warnings = [];
  const nowDate = now();
  const src = await loadSource(source, rest); // 抛错 → 调用方非 0 退出，不碰 out

  // 多线已去掉：不再拉 best-cf-ips 候选源（mergeSource 参数保留兼容，忽略）
  const mergeIps = [];

  // colo.json：缺失 / 过期 / 解析失败 → 退回纯 speed，绝不失败
  const colo = await loadColo(coloPath, nowDate.getTime());
  if (!colo.ok) warnings.push(`colo unavailable (pure-speed rule): ${colo.reason}`);
  const scores = await loadScores(scoresPath, nowDate.getTime());
  if (!scores.ok) warnings.push(`scores unavailable (colo-tier rule): ${scores.reason}`);

  let oldText = null;
  try {
    oldText = await readFile(out, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  let prevItems = [], prevState = {};
  try { const d = JSON.parse(oldText); if (Array.isArray(d?.items)) prevItems = d.items; if (d?.state && typeof d.state==="object") prevState = d.state; } catch {}
  const items = buildBest(src, { colo, scores, prevItems, prevState, mergeIps }); // 抛错 → 同上，不动 out
  const doc = { fetchedAt: nowDate.toISOString(), items, state: items.state ?? {} };

  const oldContent = oldText === null ? null : contentOf(oldText);
  const newContent = JSON.stringify({ items, state: doc.state });
  const changed = oldContent !== newContent;

  if (check) return { changed, doc, reason: "check-only", warnings };
  if (!changed) return { changed: false, doc, reason: "content unchanged; file left as is", warnings };

  await mkdir(dirname(out), { recursive: true });
  const tmp = `${out}.tmp-${process.pid}`;
  await writeFile(tmp, render(doc), "utf8");
  await rename(tmp, out);
  return { changed: true, doc, reason: oldText === null ? "created" : (oldContent === null ? "old file unparseable; rewritten" : "content changed"), warnings };
}

function parseArgs(argv) {
  const opts = { source: SOURCE_URL, mergeSource: MERGE_SOURCE_URL, colo: DEFAULT_COLO, scores: DEFAULT_SCORES, out: DEFAULT_OUT, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--source") opts.source = argv[++i];
    else if (a === "--merge-source") opts.mergeSource = isAbsolute(argv[i + 1]) ? argv[++i] : resolve(argv[++i]);
    else if (a === "--colo") opts.colo = resolve(argv[++i]);
    else if (a === "--scores") opts.scores = resolve(argv[++i]);
    else if (a === "--out") opts.out = resolve(argv[++i]);
    else if (a === "--check") opts.check = true;
    else if (a === "--help" || a === "-h") {
      console.log("usage: node subs-best/build.mjs [--source <url|file>] [--merge-source <url|file>] [--colo <file>] [--out <path>] [--check]");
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
    for (const w of r.warnings ?? []) console.error(`subs-best: warning: ${w}`);
    const summary = r.doc.items.map((x) => `${x.label}=${x.ip} speed=${x.speed} lat=${x.latency}`).join(" | ");
    console.log(JSON.stringify({ changed: r.changed, reason: r.reason, out: opts.out, fetchedAt: r.doc.fetchedAt, warnings: r.warnings ?? [] }));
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
