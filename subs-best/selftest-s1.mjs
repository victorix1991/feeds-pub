#!/usr/bin/env node
// subs-best/selftest-s1.mjs — S1 自检：最优候选合并 + colo 分档合成（不联网、不碰仓里真实 best.json / colo.json，
// 全部写在临时目录）。证据项对应派单验收 ①~⑥：
//   ① colo 缺失时输出与现行纯 speed 规则一致（buildBest(SAMPLE) 与 buildBest(SAMPLE,{colo:{ok:false}}) 完全相同）
//   ② colo 存在时美西档候选胜过第三档高 speed 候选
//   ③ best-cf-ips 源失败只用 vvhan 仍成功
//   ④ best US 段解析正确、SG 段被排除
//   ⑤ 无合格候选整体失败保上一版
//   ⑥ best.json 输出格式不变（fetchedAt + items 五标签顺序）
// 另：colo 过期 >12h / 解析失败 → 退回纯 speed；best-cf-ips 只进多线池不污染其它四标签；去重；
//     merge 候选 speed 换算方案（100/latency）与无 colo 置 0。
//
// 用法：node subs-best/selftest-s1.mjs

import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildBest, run, parseColo, coloTier, parseBestCfIpsUs, isPublicIPv4, isPublicIPv6, LABELS,
  COLO_MAX_AGE_MS,
} from "./build.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, "fixture");
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`ok   ${name}`); }
  catch (e) { fail++; console.log(`FAIL ${name}\n     ${e?.stack ?? e}`); }
}

const item = (line, ip, speed, latency, extra = {}) => ({ ip, line, name: line, latency, speed, loss: 0, checkedAt: "2026-12-18T09:00:00+08:00", ...extra });
const wrap = (items) => ({ success: true, data: { updatedAt: "2026-12-18T09:15:02+08:00", items } });

// 每标签 2~3 个候选（与旧 selftest 不同的独立小样本）
const SAMPLE = wrap([
  item("CT", "104.18.0.1", 30, 40.1),
  item("CT", "104.18.0.3", 50, 44.0),
  item("CT", "104.18.0.2", 50, 40.5),
  item("CU", "104.29.1.1", 20, 130),
  item("CU", "104.29.1.9", 500, 100),
  item("CM", "104.17.10.1", 70, 52),
  item("CM", "104.17.7.7", 70, 51.2),
  item("ALL", "172.64.150.1", 0.2, 66),
  item("ALL", "104.16.99.99", 99, 1),
  item("IPV6", "2a06:98c1:310a::3", 5, 1),
  item("IPV6", "2a06:98c1:3105:0:4063:fff3:52d6:ce4e", 0.1, 44.1),
]);
const coloOk = (m) => ({ ok: true, data: new Map(Object.entries(m).map(([ip, v]) => [ip, { colo: v.colo, latency: v.latency }])) });

// ---- ① colo 缺失 → 与现行纯 speed 规则一致 ----
await t("① colo 缺失（不存在/解析失败/过期）时输出与现行纯 speed 规则完全一致", async () => {
  const pure = buildBest(SAMPLE);
  assert.deepEqual(pure.map((x) => `${x.label} ${x.ip} ${x.speed} ${x.latency}`), [
    "电信 104.18.0.2 50 40.5",  // speed 并列 50 → latency 小的 40.5
    "联通 104.29.1.9 500 100",
    "移动 104.17.7.7 70 51.2",  // speed 并列 70 → latency 小的 51.2
    "多线 104.16.99.99 99 1",
    "IPv6 2a06:98c1:310a::3 5 1",
  ]);
  const nowMs = Date.parse("2026-12-18T02:00:00Z");
  assert.deepEqual(buildBest(SAMPLE, { colo: { ok: false, reason: "colo.json not found" } }), pure);
  assert.deepEqual(buildBest(SAMPLE, { colo: parseColo("{bad", nowMs) }), pure);
  const stale = JSON.stringify({ updatedAt: "2026-12-17T13:59:00Z", ips: { "104.18.0.1": { colo: "LAX", latency: 50 } } });
  assert.equal(parseColo(stale, nowMs).ok, false); // 12h+1min 前 → 过期
  assert.deepEqual(buildBest(SAMPLE, { colo: parseColo(stale, nowMs) }), pure);
  // 12h 内（差 30 分钟才到 12h）→ 可用
  assert.equal(parseColo(JSON.stringify({ updatedAt: "2026-12-17T14:30:00Z", ips: {} }), nowMs).ok, true);
  assert.equal(COLO_MAX_AGE_MS, 12 * 3600 * 1000);
  // run()：colo 文件不存在 / 坏 JSON → 仍成功、changed=false（与首次纯 speed 输出一致不重写）
  const dir = await mkdtemp(join(tmpdir(), "subs-best-s1a-"));
  const sp = join(dir, "source.json");
  await writeFile(sp, JSON.stringify(SAMPLE));
  const msPath = join(dir, "merge.txt");
  await writeFile(msPath, "# header\n104.18.41.210:443#SG 🇸🇬\n");
  const out = join(dir, "best.json");
  const r0 = await run({ source: sp, mergeSource: msPath, colo: join(dir, "nope.json"), out, now: () => new Date("2026-12-18T02:00:00Z") });
  assert.equal(r0.warnings.some((w) => w.includes("colo unavailable")), true);
  assert.deepEqual(r0.doc.items, pure);
  await writeFile(join(dir, "bad.json"), "{not json");
  const r1 = await run({ source: sp, mergeSource: msPath, colo: join(dir, "bad.json"), out, now: () => new Date("2026-12-18T02:15:00Z") });
  assert.equal(r1.changed, false);
  assert.deepEqual(r1.doc.items, pure);
  await rm(dir, { recursive: true, force: true });
});

// ---- ② colo 存在 → 档位优先 ----
await t("② colo 存在时美西档候选胜过第三档高 speed 候选（分档：美西 > 美中 > 其它）", async () => {
  const colo = coloOk({
    "104.18.0.1": { colo: "LAX", latency: 58.4 },  // 电信，speed 30 在美西档
    "104.18.0.2": { colo: "DFW", latency: 91.2 },  // 美中档（speed 50）
    "104.18.0.3": { colo: "SIN", latency: 41.0 },  // 第三档（speed 50 最高）
    "104.29.1.1": { colo: "SJC", latency: 63.5 },  // 联通，美西档（speed 20）
    "104.29.1.9": { colo: "ORD", latency: 82.0 },  // 第三档（speed 500 最高）
    "104.17.7.7": { colo: "DEN", latency: 77.7 },  // 移动，美中档（speed 70，lat 小）
    "104.17.10.1": { colo: "SIN", latency: 39.0 }, // 第三档（speed 70，lat 大）
    "104.16.99.99": { colo: "SIN", latency: 35.0 },// 多线，第三档 speed 99
  });
  const items = buildBest(SAMPLE, { colo });
  const by = Object.fromEntries(items.map((x) => [x.label, x]));
  assert.equal(by["电信"].ip, "104.18.0.1", "美西 LAX speed30 应胜过 DFW speed50 与 SIN speed50");
  assert.equal(by["电信"].speed, 30);
  assert.equal(by["联通"].ip, "104.29.1.1", "美西 SJC speed20 应胜过 ORD speed500");
  assert.equal(by["移动"].ip, "104.17.7.7", "美中 DEN 应胜过第三档 SIN（档内同 speed 取 latency 小，且档位优先）");
  assert.equal(by["多线"].ip, "104.16.99.99", "多线全部第三档则按档内 speed 取 99");
  assert.equal(by["IPv6"].ip, "2a06:98c1:310a::3", "IPv6 无 colo → 第三档，按 speed 取");
  assert.equal(coloTier("lax"), 0); assert.equal(coloTier("PDX"), 0); assert.equal(coloTier("den"), 1);
  assert.equal(coloTier("ORD"), 2); assert.equal(coloTier(null), 2);
});

// ---- ③ best-cf-ips 源失败 → 只用 vvhan ----
await t("③ best-cf-ips 源失败（HTTP 失败 / 解析失败 / 无 US 段）只用 vvhan 仍成功", async () => {
  const dir = await mkdtemp(join(tmpdir(), "subs-best-s1c-"));
  const sp = join(dir, "source.json");
  await writeFile(sp, JSON.stringify(SAMPLE));
  const out = join(dir, "best.json");
  // 本地文件不存在
  const r1 = await run({ source: sp, mergeSource: join(dir, "missing.txt"), colo: join(dir, "nope.json"), out, now: () => new Date("2026-12-18T02:00:00Z") });
  assert.equal(r1.changed, true);
  assert.equal(r1.warnings.some((w) => w.startsWith("merge source skipped")), true);
  assert.deepEqual(r1.doc.items.map((x) => x.ip), ["104.18.0.2", "104.29.1.9", "104.17.7.7", "104.16.99.99", "2a06:98c1:310a::3"]);
  // 只有 SG 段（格式不符：没有 US 段 → 抛错被吞）
  const sgOnly = join(dir, "sg-only.txt");
  await writeFile(sgOnly, "# header\n104.18.41.210:443#SG 🇸🇬\n");
  const r2 = await run({ source: sp, mergeSource: sgOnly, colo: join(dir, "nope.json"), out, now: () => new Date("2026-12-18T02:15:00Z") });
  assert.equal(r2.changed, false);
  assert.equal(r2.warnings.some((w) => w.includes("no US section")), true);
  assert.deepEqual(r2.doc.items.map((x) => x.ip), ["104.18.0.2", "104.29.1.9", "104.17.7.7", "104.16.99.99", "2a06:98c1:310a::3"]);
  await rm(dir, { recursive: true, force: true });
  // 注入 fetch：merge URL 全 500 → 重试后抛错被吞，vvhan URL 正常 → 仍成功
  let mergeCalls = 0;
  const fakeFetch = async (url) => {
    if (String(url).includes("merge.invalid")) { mergeCalls++; return new Response("err", { status: 500 }); }
    return new Response(JSON.stringify(SAMPLE), { status: 200, headers: { "content-type": "application/json" } });
  };
  const r3 = await run({
    source: "https://vvhan.invalid/api", mergeSource: "https://merge.invalid/top200.txt",
    colo: join(tmpdir(), "no-such-colo-s1.json"), out: join(tmpdir(), "subs-best-s1c-http.json"),
    fetchImpl: fakeFetch, retries: 2, timeoutMs: 100, check: true, now: () => new Date("2026-12-18T02:30:00Z"),
  });
  assert.equal(mergeCalls, 2);
  assert.equal(r3.doc.items.length, 5);
  assert.equal(r3.warnings.some((w) => w.includes("merge source skipped")), true);
  // vvhan 失败仍整体失败（不被吞）
  const failAll = async () => new Response("err", { status: 500 });
  await assert.rejects(() => run({ source: "https://vvhan.invalid/api", mergeSource: "https://merge.invalid/top200.txt", fetchImpl: failAll, retries: 1, timeoutMs: 100, out: join(tmpdir(), "subs-best-s1c-never.json") }), /failed after 1 attempts/);
});

// ---- ④ best US 段解析 ----
await t("④ best-cf-ips top200 真实样本：US 段 172 条全收（合法公网 IPv4 去重保序），SG 28 条全排除", async () => {
  const text = await readFile(join(FIX, "best-cf-ips-top200.txt"), "utf8");
  const us = parseBestCfIpsUs(text);
  assert.equal(us.length, 172);
  // 独立复核：逐行按行号判 SG/US
  const lines = text.split(/\r?\n/).filter((l) => l && !l.startsWith("#"));
  const sg = lines.filter((l) => l.includes("#SG")).map((l) => l.split(":")[0]);
  const usRaw = lines.filter((l) => l.includes("#US")).map((l) => l.split(":")[0]);
  assert.equal(sg.length, 28); assert.equal(usRaw.length, 172);
  assert.deepEqual(us, usRaw); // 顺序一致、无漏无重
  for (const ip of sg) assert.equal(us.includes(ip), false, `SG ${ip} 不应出现`);
  assert.equal(us[0], "172.66.47.116"); // line 30 = 第一条 US
  assert.equal(us[171], "104.17.202.13"); // line 201 = 最后一条 US
  for (const ip of us) assert.equal(isPublicIPv4(ip), true, ip);
  // 无 US 段 → 抛错
  assert.throws(() => parseBestCfIpsUs("# x\n1.1.1.1:443#SG x\n"), /no US section/);
  assert.throws(() => parseBestCfIpsUs(""), /no US section/);
  // 混入私网 / SG / 重复 → 只留合法公网 US 去重
  assert.deepEqual(parseBestCfIpsUs("1.1.1.1:443#SG x\n2.2.2.2:443#US x\n2.2.2.2:443#US x\n10.0.0.1:443#US x\n3.3.3.3:443#JP x\n4.4.4.4:443#US x\n"), ["2.2.2.2", "4.4.4.4"]);
});

// ---- 合并语义：只进多线池、不污染四标签、去重、speed 换算/置 0 ----
await t("合并：best-cf-ips US 只进多线池；不污染电信/联通/移动/IPv6；重复 IP 去重（vvhan 优先）", async () => {
  const src = wrap([
    item("CT", "104.18.0.2", 50, 40.5),
    item("CU", "104.29.1.9", 500, 100),
    item("CM", "104.17.7.7", 70, 51.2),
    item("ALL", "104.16.99.99", 99, 1),
    item("IPV6", "2a06:98c1:310a::3", 5, 1),
  ]);
  // merge 里放：一个比 ALL 赢家 speed 更高的 IP（纯 speed 下会赢多线）、一个与 CT 赢家相同的 IP、一个与 ALL 赢家相同的 IP
  const mergeIps = ["8.8.4.4", "104.18.0.2", "104.16.99.99", "1.0.0.1"];
  const pure = buildBest(src, { mergeIps: ["104.18.0.2", "104.16.99.99"] }); // 纯 speed：merge 候选 speed=0 → 不赢
  assert.deepEqual(pure.map((x) => x.ip), ["104.18.0.2", "104.29.1.9", "104.17.7.7", "104.16.99.99", "2a06:98c1:310a::3"]);
  assert.deepEqual(pure.map((x) => x.label), ["电信", "联通", "移动", "多线", "IPv6"]);
  // 四标签池不含 merge-only IP（8.8.4.4 / 1.0.0.1 不在任何非多线位置）
  for (const x of pure) { if (x.label !== "多线") assert.equal(["8.8.4.4", "1.0.0.1"].includes(x.ip), false); }
  // colo 存在 + merge 候选有 LAX colo → 多线赢家是 LAX 的 8.8.4.4（无源 speed，由 100/latency 换算）
  const colo = coloOk({ "8.8.4.4": { colo: "LAX", latency: 50 }, "104.16.99.99": { colo: "SIN", latency: 20 }, "104.18.0.2": { colo: "SIN", latency: 20 } });
  const tiered = buildBest(src, { colo, mergeIps });
  const all = tiered.find((x) => x.label === "多线");
  assert.equal(all.ip, "8.8.4.4");
  assert.equal(all.speed, 2); // 100 / 50
  assert.equal(all.latency, 50);
  assert.equal(all.updatedAt, "2026-12-18T09:15:02+08:00"); // merge 候选无 checkedAt → 用源 data.updatedAt
  assert.deepEqual(Object.keys(all), ["label", "ip", "speed", "latency", "updatedAt"]);
  // 其它四标签不受 merge 改变
  assert.equal(tiered.find((x) => x.label === "电信").ip, "104.18.0.2");
  assert.equal(tiered.find((x) => x.label === "电信").speed, 50);
  assert.equal(tiered.find((x) => x.label === "IPv6").ip, "2a06:98c1:310a::3");
  // colo 存在但 merge 候选无 colo → speed=0 第三档 → 输给第三档里 speed 高的 vvhan 赢家 104.16.99.99
  const colo2 = coloOk({ "104.16.99.99": { colo: "SIN", latency: 20 } });
  const t2 = buildBest(src, { colo: colo2, mergeIps });
  assert.equal(t2.find((x) => x.label === "多线").ip, "104.16.99.99");
  // merge 候选有 colo 无 latency → speed=0
  const t3 = buildBest(src, { colo: coloOk({ "8.8.4.4": { colo: "LAX", latency: null } }), mergeIps: ["8.8.4.4"] });
  assert.equal(t3.find((x) => x.label === "多线").ip, "8.8.4.4"); // LAX 第一档，latency Infinity 输出 0
  assert.equal(t3.find((x) => x.label === "多线").speed, 0);
  assert.equal(t3.find((x) => x.label === "多线").latency, 0);
  // 原 source / mergeIps 未被修改
  assert.equal(src.data.items.length, 5);
  assert.equal(mergeIps.length, 4);
});

// ---- ⑤ 无合格候选整体失败保旧版 ----
await t("⑤ 无合格候选（含合并后仍无）整体失败，保上一版 best.json 字节不变", async () => {
  const dir = await mkdtemp(join(tmpdir(), "subs-best-s1e-"));
  const out = join(dir, "best.json");
  const good = join(dir, "good.json");
  await writeFile(good, JSON.stringify(SAMPLE));
  const ms = join(dir, "merge.txt");
  await writeFile(ms, "# x\n");
  const r = await run({ source: good, mergeSource: ms, colo: join(dir, "nope.json"), out, now: () => new Date("2026-12-18T02:00:00Z") });
  assert.equal(r.changed, true);
  const before = await readFile(out, "utf8");
  // 各标签不合格（ALL 只有私网 IP；merge 只含 US 的合法公网 IP 但被放错标签不解决其它标签）
  const noEligible = wrap([
    item("CT", "104.18.0.2", 50, 40.5),
    item("CU", "104.29.1.9", 500, 100),
    item("CM", "104.17.7.7", 70, 51.2),
    item("ALL", "10.0.0.1", 999, 1), // 私网 → 无合格
    item("IPV6", "2a06:98c1:310a::3", 5, 1),
  ]);
  const badPath = join(dir, "bad.json");
  await writeFile(badPath, JSON.stringify(noEligible));
  const msUs = join(dir, "merge-us.txt");
  await writeFile(msUs, "# x\n172.66.47.116:443#US x\n");
  await assert.rejects(() => run({ source: badPath, mergeSource: join(dir, "missing.txt"), colo: join(dir, "nope.json"), out, now: () => new Date("2026-12-18T02:15:00Z") }), /no eligible candidate for label ALL/);
  assert.equal(await readFile(out, "utf8"), before);
  // merge 源有 US 段也不能救 ALL：merge 失败时无 eligible 依然抛错；源缺标签同理
  const noIpv6 = wrap(SAMPLE.data.items.filter((x) => x.line !== "IPV6"));
  const n6 = join(dir, "no6.json");
  await writeFile(n6, JSON.stringify(noIpv6));
  await assert.rejects(() => run({ source: n6, mergeSource: msUs, colo: join(dir, "nope.json"), out, now: () => new Date("2026-12-18T02:30:00Z") }), /no eligible candidate for label IPV6/);
  assert.equal(await readFile(out, "utf8"), before);
  await rm(dir, { recursive: true, force: true });
});

// ---- ⑥ 输出格式不变 ----
await t("⑥ best.json 输出格式不变：{fetchedAt, items}，items 五标签固定顺序，字段 label/ip/speed/latency/updatedAt，数值有限", async () => {
  const dir = await mkdtemp(join(tmpdir(), "subs-best-s1f-"));
  const sp = join(dir, "source.json");
  await writeFile(sp, JSON.stringify(SAMPLE));
  const coloPath = join(dir, "colo.json");
  await writeFile(coloPath, await readFile(join(FIX, "colo-sample.json"), "utf8"));
  const out = join(dir, "best.json");
  const now = () => new Date("2026-12-18T02:00:00Z");
  const r = await run({ source: sp, mergeSource: join(FIX, "best-cf-ips-top200.txt"), colo: coloPath, out, now });
  const text = await readFile(out, "utf8");
  const doc = JSON.parse(text);
  assert.deepEqual(Object.keys(doc), ["fetchedAt", "items"]);
  assert.equal(doc.fetchedAt, "2026-12-18T02:00:00.000Z");
  assert.deepEqual(doc.items.map((x) => x.label), LABELS.map(([, l]) => l));
  assert.deepEqual(doc.items.map((x) => x.label), ["电信", "联通", "移动", "多线", "IPv6"]);
  for (const x of doc.items) {
    assert.deepEqual(Object.keys(x), ["label", "ip", "speed", "latency", "updatedAt"]);
    assert.equal(Number.isFinite(x.speed) && x.speed >= 0, true);
    assert.equal(Number.isFinite(x.latency) && x.latency >= 0, true);
    assert.equal(typeof x.updatedAt, "string");
    assert.equal(x.label === "IPv6" ? isPublicIPv6(x.ip) : isPublicIPv4(x.ip), true, x.ip);
  }
  assert.equal(text, JSON.stringify(doc, null, 2) + "\n");
  // 同样输入再跑 → 内容没变不重写
  const r2 = await run({ source: sp, mergeSource: join(FIX, "best-cf-ips-top200.txt"), colo: coloPath, out, now: () => new Date("2026-12-18T02:15:00Z") });
  assert.equal(r2.changed, false);
  assert.equal(await readFile(out, "utf8"), text);
  await rm(dir, { recursive: true, force: true });
});

// ---- parseColo 兼容数组形式 ----
await t("parseColo 数组形式也可读；非法项忽略；updatedAt 缺失/非法 → 不可用", async () => {
  const nowMs = Date.parse("2026-12-18T02:00:00Z");
  const arr = parseColo({ updatedAt: "2026-12-18T01:00:00Z", ips: [
    { ip: "1.1.1.1", colo: "lax", latency: 10 },
    { ip: "2.2.2.2", colo: "invalid", latency: 10 },
    { ip: "3.3.3.3", colo: "SJC", latency: -1 },
  ] }, nowMs);
  assert.equal(arr.ok, true);
  assert.deepEqual(arr.data.get("1.1.1.1"), { colo: "LAX", latency: 10 });
  assert.equal(arr.data.has("2.2.2.2"), false);
  assert.deepEqual(arr.data.get("3.3.3.3"), { colo: "SJC", latency: null });
  assert.equal(parseColo({ ips: {} }, nowMs).ok, false);
  assert.equal(parseColo({ updatedAt: "not a date", ips: {} }, nowMs).ok, false);
  assert.equal(parseColo("[]", nowMs).ok, false);
});

console.log(`\nsubs-best S1 selftest: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
