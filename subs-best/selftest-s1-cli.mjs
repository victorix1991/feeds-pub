#!/usr/bin/env node
// subs-best/selftest-s1-cli.mjs — S1 自检（CLI 层，走真实 node subs-best/build.mjs 进程，不联网，全部写临时目录）
// 用法：node subs-best/selftest-s1-cli.mjs
// 证据项：
//   CLI-① colo 缺失两跑输出字节一致（第二次 changed=false，不重写），输出 = 现行纯 speed 规则
//   CLI-② colo 存在（12h 内）时多线选到美西 LAX 候选（merge 源来的 US 首条）胜过第三档高 speed；电信/联通档位优先
//   CLI-③ best-cf-ips 源失败（文件不存在）→ 退出 0，只用 vvhan 仍成功，stderr 有告警
//   CLI-④ 真实 top200 样本：SG 段 28 条全部排除（全标 LAX 也不入选），US 段首条 172.66.47.116 入选多线
//   CLI-⑤ 无合格候选（ALL 标签池为空）→ 退出非 0，旧 best.json 字节不变
//   CLI-⑥ 输出格式 {fetchedAt, items[5]}，标签顺序 电信/联通/移动/多线/IPv6，字段不变，--check 不写文件
// 注：CLI 只能跑真实时钟；colo 样本的 updatedAt 在临时目录里改写成"当前时间 - 1h"（数据形状不变）。

import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const BUILD = join(HERE, "build.mjs");
const FIX = join(HERE, "fixture");
const TOP200 = join(FIX, "best-cf-ips-top200.txt");
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`ok   ${name}`); }
  catch (e) { fail++; console.log(`FAIL ${name}\n     ${e?.stack ?? e}`); }
}
function cli(args) {
  const r = spawnSync(process.execPath, [BUILD, ...args], { encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
// 每标签 2~3 个候选（独立小样本，带 checkedAt）
const item = (line, ip, speed, latency) => ({ ip, line, name: line, latency, speed, loss: 0, checkedAt: "2026-12-18T09:00:00+08:00" });
const wrap = (items) => ({ success: true, data: { updatedAt: "2026-12-18T09:15:02+08:00", items } });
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

const dir = await mkdtemp(join(tmpdir(), "subs-best-s1cli-"));
const srcPath = join(dir, "source.json");
await writeFile(srcPath, JSON.stringify(SAMPLE));
const noColo = join(dir, "no-colo.json");
// colo 样本（fixture/colo-sample.json）：updatedAt 改成"当前时间 - 1h"。
// 标了 top200 US 首条（源行 30）172.66.47.116=SJC 60ms、104.16.9.250=SEA 70ms、104.19.85.61=PDX 74ms；
// 以及 vvhan 样本的 104.18.0.1=LAX / 104.18.0.2=DFW / 104.18.0.3=SIN / 104.29.1.1=SJC / 104.29.1.9=ORD / 104.17.7.7=DEN / 104.17.10.1=SIN / 104.16.99.99=SIN。
const FRESH_COLO = join(dir, "colo-fresh.json");
{
  const c = JSON.parse(await readFile(join(FIX, "colo-sample.json"), "utf8"));
  c.updatedAt = new Date(Date.now() - 3600e3).toISOString();
  await writeFile(FRESH_COLO, JSON.stringify(c));
}

await t("CLI-① colo 缺失：两跑字节一致（第二跑 changed=false），输出 = 现行纯 speed 规则", async () => {
  const out = join(dir, "best-nocolo.json");
  const r1 = cli(["--source", srcPath, "--merge-source", noColo, "--colo", noColo, "--out", out]);
  assert.equal(r1.code, 0, r1.stderr);
  const doc = JSON.parse(await readFile(out, "utf8"));
  assert.deepEqual(doc.items.map((x) => `${x.label} ${x.ip} ${x.speed} ${x.latency}`), [
    "电信 104.18.0.2 50 40.5",   // speed 并列 50 → latency 小时 40.5
    "联通 104.29.1.9 500 100",
    "移动 104.17.7.7 70 51.2",   // speed 并列 70 → latency 小时 51.2
    "多线 104.16.99.99 99 1",
    "IPv6 2a06:98c1:310a::3 5 1",
  ]);
  assert.match(r1.stderr, /colo unavailable/);
  const before = await readFile(out, "utf8");
  const r2 = cli(["--source", srcPath, "--merge-source", noColo, "--colo", noColo, "--out", out]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.match(r2.stdout, /"changed":false/);
  assert.equal(await readFile(out, "utf8"), before);
});

await t("CLI-② colo 存在（12h 内）：美西档胜过第三档高 speed（电信 LAX speed30 胜 DFW/SIN speed50；联通 SJC speed20 胜 ORD speed500；多线 LAX merge 候选胜 vvhan speed99）", async () => {
  const out = join(dir, "best-colo.json");
  const r = cli(["--source", srcPath, "--merge-source", TOP200, "--colo", FRESH_COLO, "--out", out]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr.includes("colo unavailable"), false, r.stderr);
  const doc = JSON.parse(await readFile(out, "utf8"));
  const by = Object.fromEntries(doc.items.map((x) => [x.label, x]));
  assert.equal(by["电信"].ip, "104.18.0.1");   // LAX 档，speed 30 < SIN/DFW 的 50
  assert.equal(by["电信"].speed, 30);
  assert.equal(by["联通"].ip, "104.29.1.1");   // SJC 档，speed 20 < ORD 的 500
  assert.equal(by["联通"].speed, 20);
  assert.equal(by["多线"].ip, "172.66.47.116"); // 172.66.47.116 是 top200 第 1 条 US（源行 30），colo-sample 里 SJC → 第一档；vvhan 的 104.16.99.99=SIN 第三档 speed 99
  assert.equal(by["多线"].speed, 100 / 60);   // 无源 speed → 100 / 实测 latency 60
  assert.equal(by["多线"].latency, 60);
  assert.equal(by["多线"].updatedAt, "2026-12-18T09:15:02+08:00"); // merge 候选无 checkedAt → 用源 data.updatedAt
});

await t("CLI-③ best-cf-ips 源失败：退出 0、只用 vvhan 成功、stderr 有告警", async () => {
  const out = join(dir, "best-nomerge.json");
  const r = cli(["--source", srcPath, "--merge-source", join(dir, "does-not-exist.txt"), "--colo", noColo, "--out", out]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /merge source skipped/);
  assert.match(r.stderr, /colo unavailable/);
  const doc = JSON.parse(await readFile(out, "utf8"));
  assert.equal(doc.items.length, 5);
  assert.equal(doc.items.find((x) => x.label === "多线").ip, "104.16.99.99");
});

await t("CLI-④ top200 真实样本：SG 段 28 条全部排除（全标 LAX 也不入选），US 段 172 条可用（首条 172.66.47.116 入选多线）", async () => {
  const text = await readFile(TOP200, "utf8");
  const sgIps = text.split(/\r?\n/).filter((l) => l.includes("#SG")).map((l) => l.split(":")[0]);
  const usIps = text.split(/\r?\n/).filter((l) => l.includes("#US")).map((l) => l.split(":")[0]);
  assert.equal(sgIps.length, 28); assert.equal(usIps.length, 172);
  // 所有 SG 都标 LAX 50ms；US 也全标 LAX 50ms（同档同 latency → 取池里先出现者）。SG 若混入会排在最前（源行 2 起）
  const colo = { updatedAt: new Date(Date.now() - 3600e3).toISOString(),
    ips: Object.fromEntries([...sgIps, ...usIps].map((ip) => [ip, { colo: "LAX", latency: 50 }])) };
  const cp = join(dir, "colo-sg-all-lax.json");
  await writeFile(cp, JSON.stringify(colo));
  const cheapAll = wrap(SAMPLE.data.items.map((x) => x.line === "ALL" ? { ...x, speed: 0.01 } : x));
  const sp = join(dir, "source-cheap-all.json");
  await writeFile(sp, JSON.stringify(cheapAll));
  const out = join(dir, "best-sg.json");
  const r = cli(["--source", sp, "--merge-source", TOP200, "--colo", cp, "--out", out]);
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(await readFile(out, "utf8"));
  const all = doc.items.find((x) => x.label === "多线");
  assert.equal(all.ip, "172.66.47.116"); // US 段首条（源行 30）；若有 SG 混入，172.64.159.6（源行 2）会先出现
  assert.equal(sgIps.includes(all.ip), false);
  assert.equal(all.speed, 2); // 100/50
  assert.equal(all.latency, 50);
});

await t("CLI-⑤ 无合格候选（IPV6 标签无任何候选 → 整体失败）：退出非 0，旧 best.json 字节不变（merge 源有 US 段也救不了别的标签）", async () => {
  const out = join(dir, "best-keep.json");
  const OLD = JSON.stringify({ fetchedAt: "2026-12-18T00:00:00.000Z", items: [{ label: "电信", ip: "104.18.0.2", speed: 50, latency: 40.5, updatedAt: "x" }] }, null, 2) + "\n";
  await writeFile(out, OLD);
  const bp = join(dir, "bad-no-ipv6.json");
  await writeFile(bp, JSON.stringify(wrap(SAMPLE.data.items.filter((x) => x.line !== "IPV6"))));
  const r = cli(["--source", bp, "--merge-source", TOP200, "--colo", FRESH_COLO, "--out", out]);
  assert.notEqual(r.code, 0, r.stdout);
  assert.match(r.stderr, /no eligible candidate for label IPV6/);
  assert.equal(await readFile(out, "utf8"), OLD);
  // 同理：ALL 标签的带标签候选全不合法（私网）时，merge 的 US 候选可补位 → 成功（不算无合格）
  const bp2 = join(dir, "bad-all-private.json");
  await writeFile(bp2, JSON.stringify(wrap([
    ...SAMPLE.data.items.filter((x) => x.line !== "ALL"),
    item("ALL", "10.0.0.1", 999, 1), // 私网 → 该带标签候选不合格
  ])));
  const out2 = join(dir, "best-merge-fills-all.json");
  const r2 = cli(["--source", bp2, "--merge-source", TOP200, "--colo", FRESH_COLO, "--out", out2]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(JSON.parse(await readFile(out2, "utf8")).items.find((x) => x.label === "多线").ip, "172.66.47.116");
});

await t("CLI-⑥ 输出格式 {fetchedAt, items[5]}、标签顺序、字段不变、--check 不写文件", async () => {
  const out = join(dir, "best-format.json");
  const args = ["--source", srcPath, "--merge-source", TOP200, "--colo", FRESH_COLO, "--out", out];
  const rc = cli([...args, "--check"]);
  assert.equal(rc.code, 0, rc.stderr);
  assert.match(rc.stdout, /"changed":true/);
  let exists = true; try { await readFile(out); } catch { exists = false; }
  assert.equal(exists, false);
  const r = cli(args);
  assert.equal(r.code, 0, r.stderr);
  const text = await readFile(out, "utf8");
  const doc = JSON.parse(text);
  assert.deepEqual(Object.keys(doc), ["fetchedAt", "items"]);
  assert.match(doc.fetchedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(doc.items.map((x) => x.label), ["电信", "联通", "移动", "多线", "IPv6"]);
  for (const x of doc.items) {
    assert.deepEqual(Object.keys(x), ["label", "ip", "speed", "latency", "updatedAt"]);
    assert.equal(Number.isFinite(x.speed) && x.speed >= 0, true);
    assert.equal(Number.isFinite(x.latency) && x.latency >= 0, true);
    assert.equal(typeof x.updatedAt, "string");
  }
  assert.equal(text, JSON.stringify(doc, null, 2) + "\n");
});

await rm(dir, { recursive: true, force: true });
console.log(`\nsubs-best S1 CLI selftest: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
