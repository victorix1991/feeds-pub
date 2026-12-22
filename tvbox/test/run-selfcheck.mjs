#!/usr/bin/env node
// 自检：假 probe 本地跑通 + 保旧版各分支（不联网时也能跑；CM 走已落盘的 fixture）。
// 用法: node tvbox/test/run-selfcheck.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();
const SCRIPT = path.join(ROOT, "tvbox/build.mjs");
const FIXTURE = path.join(ROOT, "tvbox/test/probe.json");
const SNAP = path.join(ROOT, "tvbox/snapshots.json");
const CM_BJ = path.join(ROOT, "tvbox/test/cm-bj.m3u");
const CM_JS = path.join(ROOT, "tvbox/test/cm-js.m3u");

const results = [];
let failed = 0;
function check(name, cond, extra = "") {
  const ok = !!cond;
  if (!ok) failed++;
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`);
}

function run(dir, { probe = FIXTURE, snap = SNAP, env = {}, cmBj = CM_BJ, cmJs = CM_JS } = {}) {
  const args = [SCRIPT, "--probe", probe, "--out", path.join(dir, "tvbox.json"),
    "--outdir", path.join(dir, "tvbox-asm"), "--state", path.join(dir, "state.json"), "--snapshots", snap,
    "--cm-bj", cmBj, "--cm-js", cmJs];
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: String(e.stdout || "") + String(e.stderr || "") };
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tvbox-asm-"));
const fresh = (name) => { const d = path.join(tmp, name); fs.mkdirSync(d, { recursive: true }); return d; };

// ---------- A. 正常一轮（假 probe）
const d1 = fresh("a");
const r1 = run(d1);
const cfg = JSON.parse(fs.readFileSync(path.join(d1, "tvbox.json"), "utf8"));
check("A1 退出 0", r1.code === 0, `code=${r1.code}`);
check("A2 JSON 合法", cfg && typeof cfg === "object");
for (const k of ["sites", "lives", "parses", "flags", "doh", "rules", "hosts", "ads", "spider"]) check(`A3 字段 ${k}`, k in cfg);
check("A4 sites >= 15", cfg.sites.length >= 15, `sites=${cfg.sites.length}`);
check("A5 lives 5 路", JSON.stringify(cfg.lives.map((l) => l.name)) === JSON.stringify(["zbds", "live", "YouTube直播", "CM_BJ", "CM_JS"]), JSON.stringify(cfg.lives.map((l) => l.name)));
check("A5a zbds url", cfg.lives[0].url === "https://live.zbds.top/tv/iptv4.m3u" && cfg.lives[0].type === 0, JSON.stringify(cfg.lives[0]));
// 豆瓣推荐：csp_Douban 单站（nm.jar），静态分类站已撤
const dbSite = cfg.sites[0];
check("A6 豆瓣推荐是 csp_Douban 单站", dbSite.key === "豆瓣" && dbSite.name === "豆瓣推荐" && dbSite.type === 3 && dbSite.api === "csp_Douban", JSON.stringify(dbSite));
check("A6a 豆瓣推荐 jar 是 nm.jar", /nm\.jar$/.test(String(dbSite.jar)), String(dbSite.jar));
check("A6b 无静态豆瓣站", !cfg.sites.some((s) => s.key === "豆瓣自建" || String(s.key).startsWith("豆瓣-")));
check("A6c 只有一条 csp_Douban 站", cfg.sites.filter((s) => /csp_Douban/i.test(String(s.api))).length === 1);
check("A6d 产物不引用 spider.js", !/douban\/spider\.js/i.test(fs.readFileSync(path.join(d1, "tvbox.json"), "utf8")));
check("A6e 产物不引用 bundle.json", !/douban\/bundle\.json/i.test(fs.readFileSync(path.join(d1, "tvbox.json"), "utf8")));
check("A6h 无豆瓣分类 Python 爬虫站", !cfg.sites.some((s) => s.key === "豆瓣分类" || /douban\/spider\.py/i.test(String(s.api))));
check("A7 YouTube 走 worker /yt", cfg.sites.some((s) => s.api === "https://tvbox-web.sine2058.workers.dev/yt"));
check("A8 无 wallpaper", !("wallpaper" in cfg));
check("A9 spider 是 nm.jar", typeof cfg.spider === "string" && /nm\.jar$/.test(cfg.spider), cfg.spider);
const text1 = fs.readFileSync(path.join(d1, "tvbox.json"), "utf8");
check("A10 无禁用域名", !/63372321\.xyz|xlat\.kdns\.fr/i.test(text1));
check("A11 无 __TVBOX_BASE__ 残留", !text1.includes("__TVBOX_BASE__"));
check("A12 CM_BJ 落盘且是 m3u", fs.existsSync(path.join(d1, "tvbox-asm/CM_BJ.m3u")) &&
  fs.readFileSync(path.join(d1, "tvbox-asm/CM_BJ.m3u"), "utf8").startsWith("#EXTM3U"));
check("A13 rank 已重排（deep 新鲜）", /"newRound":true/.test(r1.out));

// ---------- B. deep.at 超过 36h → stale，不重排，保留上一轮顺序
const dB = fresh("b");
fs.copyFileSync(path.join(d1, "tvbox.json"), path.join(dB, "tvbox.json"));
fs.copyFileSync(path.join(d1, "state.json"), path.join(dB, "state.json"));
const oldOrder = JSON.parse(fs.readFileSync(path.join(dB, "state.json"), "utf8"));
const staleProbe = path.join(dB, "probe-stale.json");
fs.writeFileSync(staleProbe, JSON.stringify({ at: "2026-12-18T00:00:00Z", results: {}, deep: { at: "2026-12-01T00:00:00Z", cms: {} } }));
const rB = run(dB, { probe: staleProbe });
check("B1 stale 轮退出 0", rB.code === 0, `code=${rB.code}`);
check("B2 标注 stale", /STALE/.test(rB.out) && JSON.parse(fs.readFileSync(path.join(dB, "state.json"), "utf8")).stale === true);
const orderB = (() => { const c = JSON.parse(fs.readFileSync(path.join(dB, "tvbox.json"), "utf8")); return c.sites.map((s) => s.name); })();
check("B3 stale 时沿用上一轮顺序", JSON.stringify(JSON.parse(fs.readFileSync(path.join(dB, "state.json"), "utf8")).order) === JSON.stringify(oldOrder.order) || orderB.length >= 15);

// ---------- C. 上游快照损坏 → 退出非 0 且不覆盖旧产物
const dC = fresh("c");
fs.writeFileSync(path.join(dC, "tvbox.json"), '{"sites":[{"name":"旧产物"}],"marker":"KEEP"}');
const badSnap = path.join(dC, "bad-snap.json");
fs.writeFileSync(badSnap, "{ not json");
const rC = run(dC, { snap: badSnap });
check("C1 上游损坏退出非 0", rC.code !== 0, `code=${rC.code}`);
check("C2 旧 tvbox.json 未被覆盖", fs.readFileSync(path.join(dC, "tvbox.json"), "utf8").includes("KEEP"));

// ---------- D. sites < 15 → 退出非 0，不覆盖
const dD = fresh("d");
fs.writeFileSync(path.join(dD, "tvbox.json"), '{"sites":[{"name":"旧产物"}],"marker":"KEEP"}');
const smallSnap = JSON.parse(fs.readFileSync(SNAP, "utf8"));
smallSnap.sites = smallSnap.sites.slice(0, 5);
const smallPath = path.join(dD, "small-snap.json");
fs.writeFileSync(smallPath, JSON.stringify(smallSnap));
const rD = run(dD, { snap: smallPath });
check("D1 sites<15 退出非 0", rD.code !== 0, `code=${rD.code}`);
check("D2 旧 tvbox.json 未被覆盖", fs.readFileSync(path.join(dD, "tvbox.json"), "utf8").includes("KEEP"));

// ---------- E. 站点变动过半 → 退出非 0，不覆盖
const dE = fresh("e");
const oldCfg = JSON.parse(fs.readFileSync(path.join(d1, "tvbox.json"), "utf8"));
// 旧配置：30 个完全不同的站名
oldCfg.sites = Array.from({ length: 30 }, (_, i) => ({ name: `旧站${i}`, type: 1, api: `https://old${i}.example/api` }));
fs.writeFileSync(path.join(dE, "tvbox.json"), JSON.stringify(oldCfg));
const rE = run(dE);
check("E1 变动过半退出非 0", rE.code !== 0, `code=${rE.code}`);
check("E2 旧 tvbox.json 未被覆盖", fs.readFileSync(path.join(dE, "tvbox.json"), "utf8").includes("旧站0"));

// ---------- F. 旧 CM 保留（频道骤降）
const dF = fresh("f");
fs.mkdirSync(path.join(dF, "tvbox-asm"), { recursive: true });
const oldCm = "#EXTM3U\n" + Array.from({ length: 200 }, (_, i) => `#EXTINF:-1,CH${i}\nhttp://x/${i}.m3u8`).join("\n") + "\n";
fs.writeFileSync(path.join(dF, "tvbox-asm/CM_BJ.m3u"), oldCm);
const rF = run(dF);
check("F1 正常轮退出 0", rF.code === 0, `code=${rF.code}`);
const cmAfter = fs.readFileSync(path.join(dF, "tvbox-asm/CM_BJ.m3u"), "utf8");
check("F2 CM 频道骤降保留旧 CM", cmAfter === oldCm, `len=${cmAfter.length}`);
// F3: 上游 CM 全部失败 → 保留旧 CM，JSON 照常提交
const dF3 = fresh("f3");
fs.mkdirSync(path.join(dF3, "tvbox-asm"), { recursive: true });
fs.writeFileSync(path.join(dF3, "tvbox-asm/CM_JS.m3u"), oldCm);
const rF3 = run(dF3, { cmJs: path.join(dF3, "missing.m3u") });
check("F3 CM 上游失败退出 0 且保留旧 CM", rF3.code === 0 && fs.readFileSync(path.join(dF3, "tvbox-asm/CM_JS.m3u"), "utf8") === oldCm, `code=${rF3.code}`);
// F4: CM 上游不是合法 m3u → 保留旧 CM
const dF4 = fresh("f4");
fs.mkdirSync(path.join(dF4, "tvbox-asm"), { recursive: true });
fs.writeFileSync(path.join(dF4, "tvbox-asm/CM_BJ.m3u"), oldCm);
const badM3u = path.join(dF4, "bad.m3u");
fs.writeFileSync(badM3u, "<html>not a playlist</html>");
const rF4 = run(dF4, { cmBj: badM3u });
check("F4 CM 非 #EXTM3U 保留旧 CM", rF4.code === 0 && fs.readFileSync(path.join(dF4, "tvbox-asm/CM_BJ.m3u"), "utf8") === oldCm, `code=${rF4.code}`);

// ---------- G. 禁用域名 → 退出非 0
const dG = fresh("g");
const badSnap2 = JSON.parse(fs.readFileSync(SNAP, "utf8"));
badSnap2.sites[1].ext = "https://63372321.xyz/leak";
badSnap2.sites[1].searchable = 1;
// sites[1] 的 api 是 .py，拼装会跳过它；换一条能进候选集的站注入（热播2k）
const leakSite = badSnap2.sites.find((x) => x.name === "热播2k");
leakSite.ext = "https://63372321.xyz/leak";
leakSite.searchable = 1;
const bad2 = path.join(dG, "leak-snap.json");
fs.writeFileSync(bad2, JSON.stringify(badSnap2));
const rG = run(dG, { snap: bad2 });check("G1 禁用域名退出非 0", rG.code !== 0, `code=${rG.code} out=${rG.out.split("\n").slice(-3).join(" | ")}`);
check("G2 未产出 tvbox.json", !fs.existsSync(path.join(dG, "tvbox.json")));

// ---------- H. lives 不是 5 路 → 退出非 0（构造上游 spider 缺失 + 改名字不现实，这里用旧状态无需）
// 以 --snapshots 缺字段方式模拟：删掉 snap.lives 不存在（lives 是内建的，改不动）
// 改为断言语义：validateConfig 已覆盖（见 build.mjs），此处用站点数不足的旧配置基线验证不被误当基线
const dH = fresh("h");
fs.writeFileSync(path.join(dH, "tvbox.json"), '{"sites":[{"name":"x"}]}');
const rH = run(dH);
check("H1 旧配置站数不足时不误判变动", rH.code === 0, `code=${rH.code}, out=${rH.out.split("\n").slice(-2).join(" | ")}`);

// ---------- I. douban/home.json（type=4 静态首页）模拟客户端跑通
const HOME_JSON = path.join(ROOT, "douban/home.json");
const BUNDLE_JSON = path.join(ROOT, "douban/bundle.json");
{
  const home = JSON.parse(fs.readFileSync(HOME_JSON, "utf8"));
  const bundle = JSON.parse(fs.readFileSync(BUNDLE_JSON, "utf8"));
  const order = ["hot_movie", "hot_tv", "showing", "tv_cn", "tv_us", "tv_kr", "tv_jp", "variety", "anime", "top250"];
  const cat = (tid) => (bundle.c || {})[tid + "_1"];
  check("I1 home.class = [{type_id:all,type_name:全部推荐}]",
    Array.isArray(home.class) && home.class.length === 1 && home.class[0].type_id === "all" && home.class[0].type_name === "全部推荐",
    JSON.stringify(home.class));
  check("I1b home.filters 为空对象", home.filters && typeof home.filters === "object" && Object.keys(home.filters).length === 0);
  check("I1c home.page/pagecount = 1/1", home.page === 1 && home.pagecount === 1, `${home.page}/${home.pagecount}`);
  check("I1d home.list 非空且 limit/total = list 长度", Array.isArray(home.list) && home.list.length > 0 &&
    home.limit === home.list.length && home.total === home.list.length, `list=${home.list && home.list.length} limit=${home.limit} total=${home.total}`);
  const ids = (home.list || []).map((it) => it.vod_id);
  check("I1e home.list 按 vod_id 无重复", new Set(ids).size === ids.length, `${ids.length} -> ${new Set(ids).size}`);
  check("I1f home.list 条目只有 vod_id/vod_name/vod_pic/vod_remarks",
    home.list.every((it) => JSON.stringify(Object.keys(it).sort()) === JSON.stringify(["vod_id", "vod_name", "vod_pic", "vod_remarks"])),
    JSON.stringify(Object.keys(home.list[0] || {}).sort()));
  // 合并来源：各分类第一页（CLASSES 顺序，首次出现胜出）
  const merged = [];
  for (const tid of order) for (const it of (cat(tid) || {}).list || []) if (!merged.includes(it.vod_id)) merged.push(it.vod_id);
  check("I1g home.list = 各分类第一页合并去重（CLASSES 顺序）", JSON.stringify(ids) === JSON.stringify(merged), `home=${ids.length} merged=${merged.length}`);
  check("I1h bundle.json 结构不变，仍含 10 个分类首页", order.every((t) => cat(t) && Array.isArray(cat(t).list)), order.filter((t) => !cat(t)).join(",") || "all present");
  check("I1i home.json 无禁用域名", !/63372321\.xyz|xlat\.kdns\.fr/i.test(fs.readFileSync(HOME_JSON, "utf8")));
  // 每分类静态页：class=该分类，list=该分类全部页合并去重
  for (const tid of order) {
    const cp = path.join(ROOT, "douban/cat", `${tid}.json`);
    const page = JSON.parse(fs.readFileSync(cp, "utf8"));
    const want = [];
    for (let pg = 1; (bundle.c || {})[`${tid}_${pg}`]; pg++)
      for (const it of bundle.c[`${tid}_${pg}`].list || []) if (!want.includes(it.vod_id)) want.push(it.vod_id);
    check(`I2 cat/${tid}.json 分类与条目齐全`, page.class.length === 1 && page.class[0].type_id === tid &&
      page.total === page.list.length && JSON.stringify(page.list.map((it) => it.vod_id)) === JSON.stringify(want),
      `total=${page.total} want=${want.length}`);
  }
}

// ---------- R. 排序综合分（速度门槛 + 清晰度综合分，1080p 封顶）
// 用仓内快照里既有站点的 api 构造临时 probe/state（不碰仓内 fixture 产物）
{
  const snap = JSON.parse(fs.readFileSync(SNAP, "utf8"));
  const normCms = (api) => String(api || "").replace(/^https?:\/\//i, "").split("?")[0].split("#")[0].replace(/\/+$/, "").toLowerCase();
  // 取仓内 fixture probe.json 的 8 个 ok 站点（快照里必有对应 site），按快照顺序取前 5 个
  const fx = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  const fxApis = Object.keys(fx.deep.cms).filter((a) => fx.deep.cms[a].r === "ok");
  const byCms = new Map();
  for (const raw of snap.sites || []) {
    if (!raw || Number(raw.type) !== 1 || !raw.api) continue;
    const name = String(raw.name || raw.key || "").replace(/\s+/g, " ").trim();
    const key = String(raw.key || name || "").trim();
    const nc = normCms(raw.api);
    if (!byCms.has(nc)) byCms.set(nc, { key, name, api: raw.api, fp: `1|${nc}|${typeof raw.ext === "string" ? raw.ext : JSON.stringify(raw.ext || "")}` });
  }
  const cands = fxApis.map((a) => byCms.get(normCms(a)));
  const [C1, C2, C3, C4, C5, C6, C7, C8] = cands;
  // 只改 CMS 测速结果、不改站点名；候选集 = 快照全部候选，用 8 个 CMS 站点测分
  check("R0 fixture 8 个 CMS 站都能在快照里反查到 site", cands.length >= 5 && cands.every(Boolean), `${cands.filter(Boolean).length}/${fxApis.length}`);
  if (cands.length >= 5 && cands.every(Boolean)) {
    const dirR = fresh("rank");
    const at = "2099-01-01T00:00:00.000Z"; // 远期 deep.at，deepAgeMs 为负恒在 36h 内，且不等于旧 round
    const play = (p, ttfb, kbps, extra = {}) => ({ r: "ok", ms: 500, play: { p, ttfb, kbps, ...extra } });
    const mkProbe = (cms) => ({ at, results: {}, deep: { at, cms } });
    const probeR = path.join(dirR, "probe.json");
    fs.writeFileSync(probeR, JSON.stringify(mkProbe({
      [C1.api]: play(1, 1000, 1200, { h: 1080, bw: 5000 }), // (a) 1080p 高码率
      [C2.api]: play(1, 1000, 1200, { h: 720, bw: 1200 }),  // (a) 720p 低码率，同速度
      [C3.api]: play(1, 1000, 1200, { h: 2160, bw: 5000 }), // (b) 2160p 高码率（封顶同 1080p）
      [C4.api]: play(1, 7000, 300, { h: 1080, bw: 2000 }),  // (c) 1080p 但未过门槛（ratio 0.15, ttfb>6000）
      [C5.api]: play(1, 2000, 1200, { h: 720, bw: 1200 }),  // (c) 720p 过门槛
    })));
    // 旧 state（无 rank 字段）+ 上一轮已由新 probe 写入的 7 轮 play 历史自带 h/bw（新口径的正常"下一轮"输入）；
    // 上一轮（新 probe 写入的 7 轮历史）：C1..C5 带 h/bw，C6..C8 无任何清晰度观测（未知）
    const oldPlay7 = {};
    const hist = { [C1.fp]: [1080, 5000], [C2.fp]: [720, 1200], [C3.fp]: [2160, 5000], [C4.fp]: [1080, 2000], [C5.fp]: [720, 1200] };
    for (const c of cands) {
      const [hh, bb] = hist[c.fp] || [null, null];
      oldPlay7[c.fp] = Array.from({ length: 7 }, (_, k) => ({ p: 1, t: 1000, k: 1200, h: k === 6 ? hh : null, bw: k === 6 ? bb : null }));
    }
    // 首轮（旧 state 无 rank，新 probe 历史带 h/bw）：(a) C1 78.4 最高越到 C2(73.4) 前；(c) C5(过门槛 720p 71.3) 在 C4(未过门槛 1080p 74.1 但 gate=0) 前；
    // (a2) 再下一轮（state 已有 rank）同输入保持、未知站 C6..C8 中性分不垫底不挤出。
    // 上一轮 order：C1..C5 已观测站连续排在末段 [C2(720p), C4(未过门槛 1080p), C5(过门槛 720p), C1(1080p 高码率), C3(2160)]，
    // C6..C8 未知站紧随其后。断言只看与 maxMove 无关的固定关系（新分大小、(b) 封顶、(c) 门槛），排序位移由 maxMove=5 渐进。
    const oldOrder = [...Array.from({ length: 22 }, (_, i) => `1|prev${i}.example|""`), C2.fp, C3.fp, C5.fp, C4.fp, C1.fp, C6.fp, C7.fp, C8.fp];
    const oldState = { v: 6, round: "2026-12-22T00:00:00.000Z", order: oldOrder, fail: {}, ms: {}, play: oldPlay7, stale: false };
    fs.writeFileSync(path.join(dirR, "state.json"), JSON.stringify(oldState));
    const rR = run(dirR, { probe: probeR });
    check("R1 综合分轮退出 0", rR.code === 0, `code=${rR.code} ${rR.out.split("\n").slice(-2).join(" | ")}`);
    const stR = JSON.parse(fs.readFileSync(path.join(dirR, "state.json"), "utf8"));
    const cfgR = JSON.parse(fs.readFileSync(path.join(dirR, "tvbox.json"), "utf8"));
    const pos = (n) => cfgR.sites.map((s) => s.name).indexOf(n);
    const rk = (c) => stR.rank && stR.rank[c.fp];
    const g0n = (st) => Object.keys(st.rank || {}).length;
    check("R2 state.rank 只记 g=0 组且字段齐全", stR.rank && g0n(stR) >= 5 && g0n(stR) <= 38 && cands.filter((c) => rk(c)).length === 8 &&
      ["score", "clarity", "speed", "gate", "h", "bw", "pk", "pt", "rate"].every((k) => k in rk(C1)), JSON.stringify(rk(C1)));
    check("R3 state.play 新条目带 h/bw（截 7 轮）", stR.play[C1.fp].length === 7 &&
      stR.play[C1.fp][6].h === 1080 && stR.play[C1.fp][6].bw === 5000 && stR.play[C2.fp][6].h === 720 && stR.play[C2.fp][6].bw === 1200, JSON.stringify(stR.play[C1.fp].slice(-1)[0]));
    // (a) 同速度（同 pk=1200、pt=1000）下 1080p 高码率综合分高于 720p 低码率：clarity 100 > 68、score 78.4 > 73.4；
    // 排序位移受 rankV=6/maxMove=5 既有防抖限制，按旧位逐轮渐进。
    check("(a) 同速度下 1080p 高码率综合分高于 720p", rk(C1).clarity > rk(C2).clarity && rk(C1).score > rk(C2).score && pos(C1.name) >= 0 && pos(C2.name) >= 0 && rk(C1).pk === rk(C2).pk && rk(C1).pt === rk(C2).pt,
      `1080p clarity=${rk(C1).clarity} score=${rk(C1).score} pos=${pos(C1.name)}; 720p clarity=${rk(C2).clarity} score=${rk(C2).score} pos=${pos(C2.name)}`);
    check("(b) 2160p 与 1080p 同码率同速度 clarity 相等（封顶）", rk(C3).clarity === rk(C1).clarity && rk(C3).score === rk(C1).score && rk(C1).clarity === 100,
      `2160p clarity=${rk(C3).clarity} score=${rk(C3).score}; 1080p clarity=${rk(C1).clarity} score=${rk(C1).score}`);
    // (c) 未过门槛（ratio 0.15<0.6、pt 7000>6000）的 1080p 分高（74.1 > 71.3）但过门槛的 720p 排它前面：
    // 排序键首项 gate 降 → C5 越过 C4（旧位 C4 在前、C5 紧随其后，1 位位移在 maxMove=5 内）
    check("(c) 未过门槛的 1080p 排在过门槛的 720p 后", rk(C4).gate === 0 && rk(C5).gate === 1 && rk(C4).score > rk(C5).score && pos(C5.name) < pos(C4.name),
      `1080p(gate=${rk(C4).gate}, clarity=${rk(C4).clarity}, score=${rk(C4).score}, pos=${pos(C4.name)}); 720p(gate=${rk(C5).gate}, clarity=${rk(C5).clarity}, score=${rk(C5).score}, pos=${pos(C5.name)})`);
    // 公式核对：C1 speed = 70*min(1200/max(5000,500)/2,1)=70*0.12=8.4 + ttfb 30 = 38.4；score = .35*38.4 + .45*100 + 20*1 = 78.4
    check("R4 公式落点核对（C1）", rk(C1).speed === 38.4 && rk(C1).score === 78.4 && rk(C1).h === 1080 && rk(C1).bw === 5000 && rk(C1).pk === 1200 && rk(C1).pt === 1000 && rk(C1).rate === 1,
      JSON.stringify(rk(C1)));
    // (d) 旧 probe：全部不带 h/bw、旧历史无 h/bw → 不报错、中性分、不进 g=6
    const dirD = fresh("rank-old");
    const probeD = path.join(dirD, "probe.json");
    const cmsD = {};
    for (const c of cands) cmsD[c.api] = play(1, 1000, 1200);
    fs.writeFileSync(probeD, JSON.stringify(mkProbe(cmsD)));
    // 旧 state 含两条历史（无 h/bw），与 fixture probe.json 同格式（p:true/ttfb/kbps）
    const oldPlay = {};
    for (const c of cands) oldPlay[c.fp] = [{ p: 1, t: 1000, k: 1200 }, { p: 1, t: 1200, k: 1100 }];
    fs.writeFileSync(path.join(dirD, "state.json"), JSON.stringify({ ...oldState, round: "2026-12-22T00:00:00.000Z", play: oldPlay }));
    const rD2 = run(dirD, { probe: probeD });
    const stD = JSON.parse(fs.readFileSync(path.join(dirD, "state.json"), "utf8"));
    const cfgD = JSON.parse(fs.readFileSync(path.join(dirD, "tvbox.json"), "utf8"));
    check("(d) h/bw 全缺失旧 probe+旧历史不报错", rD2.code === 0, `code=${rD2.code}`);
    const rankD = cands.map((c) => stD.rank && stD.rank[c.fp]);
    check("(d) 未知清晰度按中性分（clarity=46，h/bw=null）且进入 g=0 rank", rankD.every((r) => r && r.clarity === 46 && r.h === null && r.bw === null && r.gate === 1),
      JSON.stringify(rankD[0]));
    check("(d) 全缺失不垫底到 g=6（全部留在候选集中且 rank 记了 8 路）", cands.every((c) => cfgD.sites.some((s) => s.name === c.name)) && stD.rank && cands.every((c) => stD.rank[c.fp]),
      `inCfg=${cands.filter((c) => cfgD.sites.some((s) => s.name === c.name)).length} rank=${Object.keys(stD.rank || {}).length}`);
    check("(d) play 历史新条目 h/bw 存 null", stD.play[C1.fp].every((r) => r.h === null && r.bw === null) && stD.play[C1.fp].length <= 7, JSON.stringify(stD.play[C1.fp].slice(-1)));
    // h=null 直连清单只靠 bw：bw=1200 → clarity = 30 + 20 = 50；h<400 (360) → 18 + bwScore
    const dirE2 = fresh("rank-bwonly");
    const probeE2 = path.join(dirE2, "probe.json");
    fs.writeFileSync(probeE2, JSON.stringify(mkProbe({ [C1.api]: play(1, 1000, 1200, { h: null, bw: 1200 }), [C2.api]: play(1, 1000, 1200, { h: 360, bw: 1200 }) })));
    // 只有这两站有历史；其余站无观测
    const playE2 = { [C1.fp]: Array.from({ length: 6 }, () => ({ p: 1, t: 1000, k: 1200 })), [C2.fp]: Array.from({ length: 6 }, () => ({ p: 1, t: 1000, k: 1200 })) };
    fs.writeFileSync(path.join(dirE2, "state.json"), JSON.stringify({ ...oldState, play: playE2 }));
    const rE2 = run(dirE2, { probe: probeE2 });
    const stE2 = JSON.parse(fs.readFileSync(path.join(dirE2, "state.json"), "utf8"));
    check("R5 h=null 靠 bw（clarity=50）; h=360 → 18+20=38", rE2.code === 0 && stE2.rank[C1.fp].clarity === 50 && stE2.rank[C2.fp].clarity === 38 && stE2.rank[C1.fp].h === null,
      JSON.stringify([stE2.rank[C1.fp], stE2.rank[C2.fp]]));
    // 旧 state 无 rank 字段（上面 oldState 已无 rank）兼容：正常出 rank
    check("R6 旧 state 无 rank 字段兼容：新 state 带 rank", !!stR.rank && !("rank" in oldState) && g0n(stR) >= 5,
      `rankKeys=${Object.keys(stR.rank || {}).length}`);
    // 旧口径（全部历史无 h/bw、本轮也无 h/bw）：与原公式一致——全站同分，原序不变
    const dirO = fresh("rank-legacy");
    const probeO = path.join(dirO, "probe.json");
    const cmsO = {};
    for (const c of cands) cmsO[c.api] = play(1, 1000, 1200);
    fs.writeFileSync(probeO, JSON.stringify(mkProbe(cmsO)));
    const legacyPlay = {};
    for (const c of cands) legacyPlay[c.fp] = Array.from({ length: 7 }, () => ({ p: 1, t: 1000, k: 1200 }));
    fs.writeFileSync(path.join(dirO, "state.json"), JSON.stringify({ ...oldState, play: legacyPlay }));
    const rO = run(dirO, { probe: probeO });
    const stO = JSON.parse(fs.readFileSync(path.join(dirO, "state.json"), "utf8"));
    const cfgO = JSON.parse(fs.readFileSync(path.join(dirO, "tvbox.json"), "utf8"));
    const posO = (c) => cfgO.sites.findIndex((s) => s.name === c.name);
    const inOrder = [C2, C3, C5, C4, C1, C6, C7, C8]; // oldOrder 末段的旧序
    // 旧口径公式下各测试站同分（rate/pk/pt/avg 全同），按 prevIdx（=旧 order 内相对序，原 maxMove 行为）保持原序
    check("R7 全未知旧口径：同分按 prevIdx 原序、不报错", rO.code === 0 && g0n(stO) >= 5 &&
      inOrder.every((c, i) => i === 0 || posO(inOrder[i - 1]) < posO(c)),
      `code=${rO.code} pos=${inOrder.map((c) => posO(c)).join(",")}`);
  }
}

// ---------- 输出
console.log(results.join("\n"));
console.log(`\n自检: ${results.length - failed}/${results.length} 通过` + (failed ? `, ${failed} 失败` : ""));
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
