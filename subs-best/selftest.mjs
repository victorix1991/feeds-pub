#!/usr/bin/env node
// subs-best/selftest.mjs — 自检（不联网、不碰仓里真实的 best.json，全部写在临时目录）
//   node subs-best/selftest.mjs
// 覆盖：
//   1. 5 标签各取 speed 最快（loss==0），并列取 latency 最小，完全并列取先出现
//   2. loss!=0 / loss 缺失 / 非 CF 网段 v4 / 非法 IPv6 / 非法 IP 一律不选
//   3. 输出字段与顺序（label/ip/speed/latency/updatedAt + fetchedAt）
//   4. 内容没变不重写（fetchedAt 保持旧值、changed=false、mtime 不变）
//   5. 内容变了才重写（changed=true）
//   6. 源里其它字段变化（updatedAt/checkedAt 不变而 items 顺序无关字段变了）不影响"没变"判断
//   7. 拉源失败 / success=false / items 空 / 缺标签 / JSON 坏 → 抛错且旧文件原样保留
//   8. 用真实源样本（fixture/source-sample.json，2026-12-18 实测抓取）跑一遍得到预期 5 条

import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBest, run, isCFv4, isIPv6, contentOf, LABELS, CF_V4_CIDRS } from "./build.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`ok   ${name}`); }
  catch (e) { fail++; console.log(`FAIL ${name}\n     ${e?.stack ?? e}`); }
}

const item = (line, ip, speed, latency, loss = 0, extra = {}) => ({ ip, line, name: line, latency, speed, loss, checkedAt: "2026-12-18T09:00:00+08:00", ...extra });
const wrap = (items) => ({ success: true, data: { updatedAt: "2026-12-18T09:15:02+08:00", items } });

// ---- 样本：每个标签 3~4 个候选，最快的不排在第一个；含并列、含该被过滤的坏数据 ----
const SAMPLE = wrap([
  // CT 电信：最快 2 条 speed 都是 50（latency 40.5 vs 44.0）→ 应取 latency 小的 104.18.0.2；102.1.1.1 不是 CF 段被排除
  item("CT", "104.18.0.1", 30, 40.1),
  item("CT", "104.18.0.3", 50, 44.0),
  item("CT", "104.18.0.2", 50, 40.5),
  item("CT", "102.1.1.1", 99, 10),           // 非 CF 网段（虽是最快）
  item("CT", "104.18.0.9", 88, 1, 0.5),      // loss != 0
  // CU 联通：最快 172.64.x speed 80；一条 loss 缺失的更快（不走）
  item("CU", "104.29.1.1", 20, 130),          // 104.29.x 不在 CF 段 → 不选
  item("CU", "162.159.1.9", 80, 141.2),
  item("CU", "172.64.1.2", 60, 133.3),
  item("CU", "104.29.1.9", 500, 100, undefined), // loss 缺失
  item("CU", "104.29.1.8", 400, 100, null),      // loss null
  // CM 移动：最快 104.16.5.5 speed 70；完全并列两条取源里先出现的 104.17.7.7
  item("CM", "104.17.10.1", 70, 52),
  item("CM", "104.17.7.7", 70, 51.2),
  item("CM", "104.17.7.8", 70, 51.2),
  // ALL 多线：104.16.99.99（speed 99）最快；172.64.x 都是 CF 段但更慢；10.0.0.1 更快却不是 CF 段
  item("ALL", "172.64.150.1", 0.2, 66),
  item("ALL", "172.64.229.1", 15, 57.5),
  item("ALL", "104.16.99.99", 99, 1, 0),
  item("ALL", "10.0.0.1", 999, 1, 0),
  // IPV6：最快 2a06:98c1:310a::3 speed 3；非法 IPv6 与 "104.18.1.1" 排除
  item("IPV6", "2a06:98c1:3105:0:4063:fff3:52d6:ce4e", 0.1, 44.1),
  item("IPV6", "2a06:98c1:310a:0:5bf7:8e7b:4476:27d8", 3, 44.19),
  item("IPV6", "2a06:98c1:310a::3", 5, 1, 0),  // 合法 IPv6，更快 → 会成为赢家
  item("IPV6", "2a06:98c1:::bad", 90, 1),      // 非法
  item("IPV6", "104.18.1.1", 90, 1),           // v4 不算 IPv6
  item("IPV6", "::ffff:104.18.1.1", 90, 1),    // IPv4-mapped 不算
]);

await t("webhook 无关：CF 网段与 IPv6 校验函数", async () => {
  for (const c of CF_V4_CIDRS) assert.equal(isCFv4(c.split("/")[0]), true, c);
  assert.equal(isCFv4("104.18.0.2"), true);
  assert.equal(isCFv4("104.16.0.0"), true);
  assert.equal(isCFv4("104.23.255.255"), true);
  assert.equal(isCFv4("104.24.0.0"), true);   // 104.24.0.0/14 + 104.16.0.0/13 合起来只到 104.27.255.255，104.28+ 不在 CF 段
  assert.equal(isCFv4("104.27.255.255"), true);
  assert.equal(isCFv4("104.28.0.0"), false);
  assert.equal(isCFv4("104.32.0.0"), false);
  assert.equal(isCFv4("172.64.0.1"), true);
  assert.equal(isCFv4("162.158.0.0"), true);
  assert.equal(isCFv4("162.159.160.225"), true);
  assert.equal(isCFv4("162.160.0.0"), false);
  assert.equal(isCFv4("1.1.1.1"), false);
  assert.equal(isCFv4("8.8.8.8"), false);
  assert.equal(isCFv4("256.1.1.1"), false);
  assert.equal(isCFv4("2a06:98c1::1"), false);
  assert.equal(isIPv6("2a06:98c1:310a:0:5bf7:8e7b:4476:27d8"), true);
  assert.equal(isIPv6("2a06:98c1::1"), true);
  assert.equal(isIPv6("2a06:98c1:::1"), false);
  assert.equal(isIPv6("2a06:98c1:310a:0:5bf7:8e7b:4476:27d8:1"), false);
  assert.equal(isIPv6("104.18.1.1"), false);
  assert.equal(isIPv6("::ffff:104.18.1.1"), false);
  assert.equal(isIPv6("2a06:98c1:310a:0:5bf7:8e7b:4476:zzzz"), false);
  assert.equal(isIPv6(" 2a06:98c1::1"), false);
});

await t("样本：5 标签各取最快（loss==0，并列取 latency 最小，过滤坏数据）", async () => {
  const items = buildBest(SAMPLE);
  assert.deepEqual(items.map((x) => x.label), ["电信", "联通", "移动", "多线", "IPv6"]);
  const by = Object.fromEntries(items.map((x) => [x.label, x]));
  assert.deepEqual(by["电信"], { label: "电信", ip: "104.18.0.2", speed: 50, latency: 40.5, updatedAt: "2026-12-18T09:00:00+08:00" });
  assert.deepEqual(by["联通"], { label: "联通", ip: "162.159.1.9", speed: 80, latency: 141.2, updatedAt: "2026-12-18T09:00:00+08:00" });
  assert.deepEqual(by["移动"], { label: "移动", ip: "104.17.7.7", speed: 70, latency: 51.2, updatedAt: "2026-12-18T09:00:00+08:00" });
  assert.deepEqual(by["多线"], { label: "多线", ip: "104.16.99.99", speed: 99, latency: 1, updatedAt: "2026-12-18T09:00:00+08:00" });
  assert.deepEqual(by["IPv6"], { label: "IPv6", ip: "2a06:98c1:310a::3", speed: 5, latency: 1, updatedAt: "2026-12-18T09:00:00+08:00" });
  for (const x of items) assert.deepEqual(Object.keys(x), ["label", "ip", "speed", "latency", "updatedAt"]);
});

await t("非 CF v4（如 1.1.1.1 / 8.8.8.8 虽更快）不选；全部不合格则抛错", async () => {
  const s = wrap([
    item("CT", "8.8.8.8", 999, 1), item("CT", "104.18.1.1", 1, 10),
    item("CU", "172.64.1.1", 1, 10), item("CM", "104.17.1.1", 1, 10),
    item("ALL", "172.64.1.1", 1, 10), item("IPV6", "2a06:98c1::1", 1, 10),
  ]);
  const items = buildBest(s);
  assert.equal(items.find((x) => x.label === "电信").ip, "104.18.1.1");
  // 只有一条候选且 loss!=0 → 该标签无合格 → 抛错
  const bad = wrap([
    item("CT", "104.18.1.1", 1, 10, 1), item("CU", "172.64.1.1", 1, 10), item("CM", "104.17.1.1", 1, 10),
    item("ALL", "172.64.1.1", 1, 10), item("IPV6", "2a06:98c1::1", 1, 10),
  ]);
  assert.throws(() => buildBest(bad), /no eligible candidate for label CT/);
});

await t("speed 非数值 / 负数 / 缺 latency 不选；未知标签忽略；线上出现重复 ip 不报错", async () => {
  const sm = wrap([
    item("CT", "104.18.1.2", 5, 10),
    { ...item("CT", "104.18.1.3", 0, 10), speed: "99" }, // 字符串 speed 不算数值
    item("CT", "104.18.1.4", -1, 10),
    { ...item("CT", "104.18.1.5", 77, 10), latency: undefined },
    item("CU", "172.64.1.1", 1, 10), item("CM", "104.17.1.1", 1, 10), item("ALL", "172.64.1.1", 1, 10),
    item("IPV6", "2a06:98c1::1", 1, 10), item("IPV6", "2a06:98c1::1", 1, 10),
    item("XX", "104.18.1.1", 100, 1),
  ]);
  const items = buildBest(sm);
  assert.equal(items.find((x) => x.label === "电信").ip, "104.18.1.2");
  assert.equal(items.length, 5);
});

// ---- 没变不提交逻辑：用临时文件 + 本地 fixture 源跑 run() ----
const dir = await mkdtemp(join(tmpdir(), "subs-best-selftest-"));
const samplePath = join(dir, "source.json");
await writeFile(samplePath, JSON.stringify(SAMPLE));

await t("首次运行：写文件，changed=true，fetchedAt 用传入时钟", async () => {
  const out = join(dir, "best.json");
  const r = await run({ source: samplePath, out, now: () => new Date("2026-12-18T01:00:00Z") });
  assert.equal(r.changed, true);
  const doc = JSON.parse(await readFile(out, "utf8"));
  assert.equal(doc.fetchedAt, "2026-12-18T01:00:00.000Z");
  assert.equal(doc.items.length, 5);
  assert.deepEqual(Object.keys(doc), ["fetchedAt", "items"]);
});

await t("内容没变：changed=false，不重写（fetchedAt 保持旧值、mtime 不变）", async () => {
  const out = join(dir, "best.json");
  const before = await readFile(out, "utf8");
  const m1 = (await stat(out)).mtimeMs;
  const r = await run({ source: samplePath, out, now: () => new Date("2026-12-18T01:15:30Z") });
  assert.equal(r.changed, false);
  const after = await readFile(out, "utf8");
  assert.equal(after, before); // 字节级不变
  assert.equal(JSON.parse(after).fetchedAt, "2026-12-18T01:00:00.000Z");
  assert.equal((await stat(out)).mtimeMs, m1);
});

await t("源里无关字段变化（data.updatedAt 变了、items 重排）但 5 条内容一致 → 仍 changed=false", async () => {
  const out = join(dir, "best.json");
  const before = await readFile(out, "utf8");
  const all = SAMPLE.data.items;
  const winners = buildBest(SAMPLE).map((x) => all.find((it) => it.ip === x.ip));
  // 每个标签只留 1 条（= 赢家），再倒序 + 改 data.updatedAt
  const shuffled = wrap([...winners].reverse());
  shuffled.data.updatedAt = "2026-12-18T09:30:00+08:00";
  const sp = join(dir, "source2.json");
  await writeFile(sp, JSON.stringify(shuffled));
  const r = await run({ source: sp, out, now: () => new Date("2026-12-18T01:30:00Z") });
  assert.equal(r.changed, false);
  assert.equal(await readFile(out, "utf8"), before);
});

await t("更快的新 IP 出现：changed=true，文件重写，fetchedAt 更新为新时钟", async () => {
  const out = join(dir, "best.json");
  // 把已选中的 CU 162.159.1.9 的 speed 降下来 → 应改选 172.64.1.2（speed 60，次快）
  const changed = wrap(SAMPLE.data.items.map((x) => x.line === "CU" && x.ip === "162.159.1.9" ? { ...x, speed: 19 } : x));
  const sp = join(dir, "source3.json");
  await writeFile(sp, JSON.stringify(changed));
  const r = await run({ source: sp, out, now: () => new Date("2026-12-18T01:45:00Z") });
  assert.equal(r.changed, true);
  const doc = JSON.parse(await readFile(out, "utf8"));
  assert.equal(doc.fetchedAt, "2026-12-18T01:45:00.000Z");
  assert.equal(doc.items.find((x) => x.label === "联通").ip, "172.64.1.2");
  assert.equal(doc.items.find((x) => x.label === "联通").speed, 60);
});

await t("仅 updatedAt（checkedAt）变化 → 算内容变了（changed=true）", async () => {
  const out = join(dir, "best.json");
  const changed = wrap(SAMPLE.data.items.map((x) => ({ ...x, checkedAt: "2026-12-18T09:31:00+08:00" })));
  const sp = join(dir, "source4.json");
  await writeFile(sp, JSON.stringify(changed));
  const r = await run({ source: sp, out, now: () => new Date("2026-12-18T02:00:00Z") });
  assert.equal(r.changed, true);
  assert.equal(JSON.parse(await readFile(out, "utf8")).items[0].updatedAt, "2026-12-18T09:31:00+08:00");
});

await t("旧文件损坏（非 JSON）→ 视为变了，重写", async () => {
  const out = join(dir, "corrupt.json");
  await writeFile(out, "{not json");
  const r = await run({ source: samplePath, out, now: () => new Date("2026-12-18T02:15:00Z") });
  assert.equal(r.changed, true);
  assert.equal(JSON.parse(await readFile(out, "utf8")).items.length, 5);
});

await t("失败保旧版：源缺少标签 / success=false / items 空 / 源 JSON 坏 / 拉源 HTTP 失败 → 抛错且旧文件字节不变", async () => {
  const out = join(dir, "best.json");
  const before = await readFile(out, "utf8");
  const cases = [
    ["缺标签", wrap(SAMPLE.data.items.filter((x) => x.line !== "IPV6"))],
    ["success=false", { success: false, data: SAMPLE.data }],
    ["items 为空", wrap([])],
    ["data 缺失", { success: true }],
    ["顶层不是对象", "hello"],
  ];
  for (const [name, payload] of cases) {
    const sp = join(dir, `bad-${encodeURIComponent(name)}.json`);
    await writeFile(sp, JSON.stringify(payload));
    await assert.rejects(() => run({ source: sp, out, now: () => new Date("2026-12-18T03:00:00Z") }), undefined, name);
    assert.equal(await readFile(out, "utf8"), before, name);
  }
  const broken = join(dir, "broken.json");
  await writeFile(broken, "{");
  await assert.rejects(() => run({ source: broken, out }));
  assert.equal(await readFile(out, "utf8"), before);
  // HTTP 失败（注入 fetch：先 500 再断连，重试 3 次后抛错）
  let calls = 0;
  const failingFetch = async () => { calls++; if (calls === 1) return new Response("err", { status: 500 }); throw new Error("ECONNRESET"); };
  await assert.rejects(() => run({ source: "https://example.invalid/api/bestCFIP", out, fetchImpl: failingFetch, retries: 3, timeoutMs: 100, now: () => new Date("2026-12-18T03:15:00Z") }), /failed after 3 attempts/);
  assert.equal(calls, 3);
  assert.equal(await readFile(out, "utf8"), before);
});

await t("--check 不写文件", async () => {
  const out = join(dir, "check-only.json");
  const r = await run({ source: samplePath, out, check: true });
  assert.equal(r.changed, true);
  await assert.rejects(() => stat(out));
});

await t("真实源样本（2026-12-18 实测）→ 5 条：电信 104.18.43.189 / 联通 162.159.160.225 / 移动 104.17.100.237 / 多线 172.64.229.212 / IPv6 2a06:98c1:310a:0:5bf7:8e7b:4476:27d8", async () => {
  const real = JSON.parse(await readFile(join(HERE, "fixture", "source-sample.json"), "utf8"));
  const items = buildBest(real);
  assert.deepEqual(items.map((x) => `${x.label} ${x.ip} ${x.speed}`), [
    "电信 104.18.43.189 48.71",
    "联通 162.159.160.225 24.36",   // 源里最快 104.29.126.157(27.5) 不在 CF 段，被排除
    "移动 104.17.100.237 1.11",
    "多线 172.64.229.212 14.41",
    "IPv6 2a06:98c1:310a:0:5bf7:8e7b:4476:27d8 0.38",
  ]);
  // 独立复核：每个标签在 loss==0 下 selected 的 speed 是最大值，并列时 latency 最小
  const want = { CT: "电信", CU: "联通", CM: "移动", ALL: "多线", IPV6: "IPv6" };
  for (const [line, label] of Object.entries(want)) {
    // v4 标签只算 CF 网段；IPV6 标签只算合法 IPv6
    const pool = real.data.items.filter((x) => x.line === line && x.loss === 0 && (line === "IPV6" ? isIPv6(x.ip) : isCFv4(x.ip)));
    const maxSpeed = Math.max(...pool.map((x) => x.speed));
    const sel = items.find((x) => x.label === label);
    assert.equal(sel.speed, maxSpeed, line);
    const minLat = Math.min(...pool.filter((x) => x.speed === maxSpeed).map((x) => x.latency));
    assert.equal(sel.latency, minLat, line);
    assert.ok(pool.some((x) => x.ip === sel.ip && x.speed === sel.speed && x.latency === sel.latency && x.loss === 0), line);
  }
});

await t("contentOf：仅 items 参与比较（fetchedAt 不影响）", async () => {
  const a = JSON.stringify({ fetchedAt: "x", items: [{ a: 1 }] });
  const b = JSON.stringify({ fetchedAt: "y", items: [{ a: 1 }] });
  assert.equal(contentOf(a), contentOf(b));
  assert.equal(contentOf("bad"), null);
});

await rm(dir, { recursive: true, force: true });
console.log(`\nsubs-best selftest: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
