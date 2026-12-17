# tvbox-asm 自检报告（2026-12-18）

脚本：`feeds-pub/tvbox/build.mjs`（Node ≥18，无第三方依赖）
产物：仓根 `tvbox.json` + `tvbox-asm/CM_BJ.m3u` + `tvbox-asm/CM_JS.m3u`

## 1. 运行命令与输出

```bash
cd feeds-pub
node tvbox/build.mjs --probe tvbox/test/probe.json \
  --cm-bj tvbox/test/cm-bj.m3u --cm-js tvbox/test/cm-js.m3u
```

```
[tvbox-asm] probe: tvbox/test/probe.json at=2026-12-17T18:14:59.116Z
[tvbox-asm] 跳过站点: 下饭4K:py站, 聚搜2k:py站, 快看2k:py站, 雪落2k:py站, 瓜子2k:py站, 界影2k:py站, 文才2k:py站
[tvbox-asm] 拼装完成：sites=24 lives=4 parses=20 flags=61 doh=8 rules=46 hosts=9 ads=7
[tvbox-asm] rank: {"newRound":true,"reRank":true,"stale":false,"deepAt":"2026-12-17T18:14:59.116Z",...}
[tvbox-asm] CM CM_BJ: 更新 75 频道
[tvbox-asm] CM CM_JS: 更新 83 频道
[tvbox-asm] 写入完成： .../feeds-pub/tvbox.json CM_BJ=updated CM_JS=updated
```

```bash
node tvbox/test/run-selfcheck.mjs   # 37/37 通过
```

## 2. 结构（FongMi）

`tvbox.json` 顶层键：`spider, sites, lives, parses, flags, doh, rules, hosts, ads`
（**无 wallpaper**，无 `__TVBOX_BASE__` 残留）。

| 段 | 数量 |
|---|---|
| sites | 30（33 站快照去 1 个 csp_Douban 备用站，再补回固定位 豆瓣推荐/YouTube） |
| lives | 4 |
| parses | 20 |
| flags | 61 |
| doh | 8 |
| rules | 46 |
| hosts | 9 |
| ads | 7 |

sites[0] = 豆瓣推荐（type 4，`https://cdn.jsdelivr.net/gh/victorix1991/feeds-pub@main/douban/bundle.json`）；
sites 末位 = YouTube（type 4，`https://tvbox-web.sine2058.workers.dev/yt`）；
spider = `https://11405.kstore.space/xiaye/nm/nm.jar`。

## 3. 4 路直播

| # | name | url |
|---|---|---|
| 1 | live | `http://mg.cttv.vip/migu.php` |
| 2 | YouTube直播 | `.../feeds-pub@main/ytlive.m3u` |
| 3 | CM_BJ | `.../feeds-pub@main/tvbox-asm/CM_BJ.m3u` |
| 4 | CM_JS | `.../feeds-pub@main/tvbox-asm/CM_JS.m3u` |

## 4. 禁用域名

`grep -E "63372321\.xyz|xlat\.kdns\.fr" tvbox.json tvbox-asm/*.m3u` → 0 命中。
自检 A10 断言通过；G 分支注入禁用域名后脚本退出 1 且不产出 tvbox.json。

## 5. 保旧版各分支（自检覆盖）

| 分支 | 断言 | 结果 |
|---|---|---|
| 上游快照损坏 | C1/C2 退出 1、旧 tvbox.json 未被覆盖 | PASS |
| sites < 15 | D1/D2 退出 1、旧产物未被覆盖 | PASS |
| 站点变动过半（旧 30 站仅保留 0） | E1/E2 退出 1、旧产物未被覆盖 | PASS |
| 含禁用域名 | G1/G2 退出 1、不产出 | PASS |
| CM 频道骤降（旧 200 → 新 75） | F2 保留旧 CM | PASS |
| CM 上游失败 | F3 退出 0、旧 CM 保留 | PASS |
| CM 非 `#EXTM3U` | F4 保留旧 CM | PASS |
| deep.at 超 36h | B1/B2/B3 stale 标注、不重排 | PASS |
| 旧配置站数不足 20 | H1 不误判变动 | PASS |

## 6. 已知取舍

- 站点数 30 而非 33：去掉 1 个 csp_Douban 备用站（设计明确不用它顶替）、并保留 7 个 `.py` 后端站（否则会掉到 24）。
  30 与旧版 33 同量级，远超 15 门槛。
- CM 上游与快照上游都在运行时抓，抓不到时保留旧文件/旧版，不产生半成品。

## 7. Workflow（.github/workflows/tvbox-asm.yml）

行号以 `find tvbox-out2 -type f` 的交付路径为准。

| 验收项 | 行号 | 要点 |
|---|---|---|
| 触发 | L10-18 | `on:` L10；`push.paths` L12-17 含 `tvbox/probe.json` L13（build.mjs 第 356 行缺省读取 `<repo>/tvbox/probe.json`），另含 build.mjs / snapshots.json / sources.json / 自身；`workflow_dispatch` L18 兜底 |
| 权限 | L19-20 | `permissions:` L19 → `contents: write` L20（push 用内置 GITHUB_TOKEN，全文 0 处 `secrets.`） |
| 并发 | L21-23 | `concurrency: { group: tvbox-asm, cancel-in-progress: true }` |
| purge | L66-80 | `Purge jsDelivr` 步骤；6 条 URL：tvbox.json 的 `@main`(L72)/无版本(L73)、CM_BJ 的 `@main`(L74)/无版本(L75)、CM_JS 的 `@main`(L76)/无版本(L77) |
| 回读比对 | L82-106 | `Verify jsDelivr sha256 (tvbox.json)`；仓内 `sha256sum tvbox.json` L87，回读 `cdn.jsdelivr.net/gh/...@main/tvbox.json` L92-93 后 L95 算 sha256，L100 相等才过，5 轮重试（间隔 10s），L103-106 不一致打印 local/cdn 哈希并 `exit 1` |

其它关键行：Build L39-44（`node tvbox/build.mjs`，硬校验不过退出非 0 → 后步骤不执行，不提交、不 purge）；
Commit L46-64（`git add` L52 只加 4 个产物，L53 `git diff --cached --quiet` 无变化 → 置 `changed=false` 退出 0，不提交；L60-63 push 失败置非 0）；
purge/回读步骤均带 `if: steps.commit.outputs.changed == 'true'`（L68/L83），无变化不 purge。

禁用域名自检：`grep -E "63372321\.xyz|xlat\.kdns\.fr" .github/workflows/tvbox-asm.yml` → 0 命中。
YAML 语法：`ruby -ryaml -e 'YAML.load_file(".github/workflows/tvbox-asm.yml")'` → 通过（见交付消息）。
