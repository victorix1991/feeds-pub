# tvbox/ — 拼装脚本（tvbox-asm）

无第三方依赖（Node 18+ `fetch`）。读 `tvbox/snapshots.json` + `tvbox/probe.json`（可选），
输出仓根 `tvbox.json` 与 `tvbox-asm/CM_BJ.m3u`、`tvbox-asm/CM_JS.m3u`（+ 排序状态 `tvbox/state.json`）。

## 跑法

```bash
node tvbox/build.mjs \
  --probe tvbox/test/probe.json \
  --cm-bj tvbox/test/cm-bj.m3u --cm-js tvbox/test/cm-js.m3u
```
不带 `--cm-*` 时从上游抓（raw.githubusercontent.com）。`TVBOX_FETCH_TIMEOUT_MS` / `TVBOX_FETCH_RETRIES`
可调短超时与重试次数（默认 8000ms / 2）。

自检（37 项，含保旧版各分支）：
```bash
node tvbox/test/run-selfcheck.mjs
```

## 输入 / 输出

| 文件 | 说明 |
|---|---|
| `tvbox/snapshots.json` | 上游源快照（sites/parses/flags/doh/rules/hosts/ads/spider） |
| `tvbox/sources.json` | 追加的公开聚合源（本单为空） |
| `tvbox/probe.json` | `{ at, results, deep:{ at, cms:{api:{r,ms,play}}, lives, parses } }`；缺省/损坏 → 只降级不重排 |
| `tvbox/test/probe.json` | 假 probe fixture |
| `tvbox/state.json` | 上一轮 rank 状态（order/fail/ms/play/round/stale），由脚本写出 |
| `tvbox.json` | FongMi 结构：`{spider, sites, lives, parses, flags, doh, rules, hosts, ads}`（**无 wallpaper**） |
| `tvbox-asm/CM_BJ.m3u` `CM_JS.m3u` | 直播源，从上游抓并校验 `#EXTM3U` / `#EXTINF` |

## 自引用（产物里不得出现自家域名）

- 豆瓣推荐 → `https://cdn.jsdelivr.net/gh/victorix1991/feeds-pub@main/douban/bundle.json`
- YouTube → `https://tvbox-web.sine2058.workers.dev/yt`
- zbds → `https://live.zbds.top/tv/iptv4.m3u`（外部直连，不落盘）；YouTube直播 → `.../feeds-pub@main/ytlive.m3u`；CM_BJ / CM_JS → `.../tvbox-asm/CM_*.m3u`
- spider 固定 `https://11405.kstore.space/xiaye/nm/nm.jar`；禁用域名 `63372321.xyz` / `xlat.kdns.fr` 出现即拒绝输出。

## 校验保旧版（任一硬校验不过 → 退出非 0，不覆盖旧产物）

1. 输出 JSON 不合法
2. `sites.length < 15`
3. `lives` 名字必须正好 `["zbds","live","YouTube直播","CM_BJ","CM_JS"]`（zbds 置首：江苏电信下 live/CM 播不了，zbds 可出流；旧 4 路保留兜底）
4. 站点变动过半：旧 `tvbox.json` 站数 ≥ 20 且新站名交集 < 旧/2
5. 产物文本含禁用域名
6. CM：非 `#EXTM3U`/`#EXTINF` 或频道数 < 旧的一半 → 保留旧 CM（JSON 仍提交）；上游失败同理
7. 上游快照不可读/损坏 → 保旧版
8. `deep.at` 超过 36h → 不重排，沿用上一轮顺序，`state.stale=true`
