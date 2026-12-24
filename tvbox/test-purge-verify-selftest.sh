#!/usr/bin/env bash
# tvbox purge-verify 本地自检（不联网，不碰真 purge，零密钥）。
# 用本地假 HTTP 服务（node 内置 http，127.0.0.1 随机端口）模拟 purge.jsdelivr.net / fastly / cdn / gcore / testingcf，
# 通过 PV_* 环境变量把 purge-verify.mjs 指向假服务，PV_WAIT_PLAN="0,0.1,0.2,0.3" 缩短等待；断言退出码、::warning::、计数与 summary：
#   1) purge finished + fastly 一致 → rc=0，OK 字样，无 ::warning::，无二次 purge，无多端点诊断
#   2) purge throttled → ::warning:: 明示该文件；不二次 purge（purge 计数=1）；到时限不一致 rc=1
#   3) fastly 始终旧 + 其余端点新（复现 2026-12-24 10:25Z 部分边缘）→ ::warning:: 汇总含端点对照、rc=1、summary 表含 fastly 旧/cdn|gcore|testingcf 新
#   4) changed 不含 tvbox.json → 跳过回读 rc=0（fastly 回读计数=0）
#   5) 首轮 purge finished 未 throttled、fastly 始终旧 → 恰二次 purge 一次（tvbox.json purge 计数=2）；到时限 rc=1，诊断只读其余端点一次
#   6) 不设 PV_DIAG_BASES / PV_PURGE_BASE / PV_FASTLY_BASE / PV_REPO 时（走默认真地址，只 --print-urls 不联网），
#      脚本构造出的 URL 都能被 URL 解析：purge/fastly 为 https://purge|fastly.jsdelivr.net，
#      三个诊断 URL protocol=https:、host 分别为 cdn/gcore/testingcf.jsdelivr.net；
#      另验裸主机名覆盖（PV_DIAG_BASES=cdn.jsdelivr.net 等）自动补 https://，已带 http:// 的原样用。
# 任一例不符 → exit 非 0。总时长 <30s（实际约 4-5s）。
# 用法：bash tvbox/test-purge-verify-selftest.sh   （在仓根或任意目录均可）
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
VERIFY="$SCRIPT_DIR/purge-verify.mjs"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# ---- 本地假端点 ----
# 用法：node fake-server.mjs <portfile>；端点由环境变量 FAKE_* 配置（每个用例起一个，或在同进程内改不了 → 每例起一个）
cat > "$TMP/fake-server.mjs" <<'EOF'
import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const portFile = process.argv[2];
const NEW_BODY = process.env.FAKE_NEW_BODY || "NEW";
const OLD_BODY = process.env.FAKE_OLD_BODY || "OLD";
const MODE = process.env.FAKE_MODE || "ok"; // ok | throttled | stale
const counts = {};
const delayMs = Number(process.env.FAKE_DELAY_MS || "0");

function handler(req, res) {
  const u = new URL(req.url, "http://x");
  const p = u.pathname; // /<endpoint>/<...>
  const m = p.match(/^\/([^/]+)\/(.*)$/);
  const endpoint = m ? m[1] : "?";
  const rest = m ? m[2] : p;
  const key = `${endpoint} ${rest}`;
  counts[key] = (counts[key] || 0) + 1;
  if (p === "/__counts") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(counts));
    return;
  }
  if (p === "/__sha") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ new: sha(NEW_BODY), old: sha(OLD_BODY) }));
    return;
  }
  const send = () => {
    if (endpoint === "purge") {
      const file = rest.replace(/^gh\/[^@]+@main\//, "");
      let body;
      if (file === "tvbox.json" && MODE === "throttled") {
        body = { status: "finished", id: "thr-1", timestamp: "2026-12-24T10:00:00Z", throttled: true, message: "Too many requests, please try again later." };
      } else if (file === "tvbox.json" && MODE === "stale" && counts[key] >= 2) {
        body = { status: "finished", id: "purge-2", timestamp: "2026-12-24T10:00:01Z", throttled: false };
      } else {
        body = { status: "finished", id: "purge-1", timestamp: "2026-12-24T10:00:00Z", throttled: false };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    // 读端点：fastly / cdn / gcore / testingcf
    const isNew = endpoint === "fastly" ? (MODE === "ok") : (MODE !== "ok");
    const body = isNew ? NEW_BODY : OLD_BODY;
    const headers = {
      "content-type": "application/json",
      "cache-control": "public, max-age=43200, s-maxage=43200",
      "age": isNew ? "5" : "39901",
      "x-cache": isNew ? "MISS" : "HIT",
      "x-served-by": isNew ? "cache-fra-egrp1 new" : "cache-fra-egrp1 old",
    };
    res.writeHead(200, headers);
    res.end(body);
  };
  if (delayMs > 0) setTimeout(send, delayMs); else send();
}

const srv = http.createServer(handler);
srv.listen(0, "127.0.0.1", () => {
  fs.writeFileSync(portFile, String(srv.address().port));
});
EOF

start_server() { # start_server <portfile> <FAKE_MODE> [FAKE_DELAY_MS]
  local pf="$1" mode="$2" delay="${3:-0}"
  : > "$pf"
  FAKE_NEW_BODY="$NEW_BODY" FAKE_OLD_BODY="$OLD_BODY" FAKE_MODE="$mode" FAKE_DELAY_MS="$delay" \
    node "$TMP/fake-server.mjs" "$pf" &
  SRV_PID=$!
  for _ in $(seq 1 100); do
    [ -s "$pf" ] && break
    sleep 0.05
  done
  PORT="$(cat "$pf")"
  [ -n "$PORT" ] || { echo "fake server failed to start"; exit 1; }
}
stop_server() { [ -n "${SRV_PID:-}" ] && kill "$SRV_PID" 2>/dev/null; wait "$SRV_PID" 2>/dev/null; SRV_PID=""; }

counts() { curl -fsS "http://127.0.0.1:$PORT/__counts"; }
count_of() { # count_of <json> <endpoint> <file>  → 该 endpoint+file 次数（tvbox.json 用 key 子串匹配）
  node -e 'const c=JSON.parse(process.argv[1]); const ep=process.argv[2], f=process.argv[3]; let n=0; for (const [k,v] of Object.entries(c)) { if (k.startsWith(ep+" ") && k.endsWith(f)) n+=v; } console.log(n)' "$1" "$2" "$3"
}

NEW_BODY='{"spider":"v-NEW","sites":[]}'
OLD_BODY='{"spider":"v-OLD","sites":[]}'
printf '%s' "$NEW_BODY" > "$TMP/tvbox.json"
printf 'local sha: %s\n' "$(sha256sum "$TMP/tvbox.json" | awk '{print $1}')"


# run_verify <port> <summary_file> <changed> [plan]  → 输出到 stdout，rc 存 VERIFY_RC
# 假服务的路由是 /<endpoint>/gh/<repo>@main/<file>，每个端点一个 base URL（必须带 scheme）。
# PV_TIME_SCALE=0.005：plan "0,20,40,70,110,150" 缩成 0/0.1/0.2/0.35/0.55/0.75s，70s 阈值同比例缩成 0.35s。
run_verify() { # run_verify <port> <summary_file> <log_file> <changed> [plan]
  local port="$1" summary="$2" log="$3" changed="$4" plan="${5:-0,20,40,70,110,150}"
  PV_PURGE_BASE="http://127.0.0.1:$port/purge" PV_FASTLY_BASE="http://127.0.0.1:$port/fastly" \
  PV_DIAG_BASES="http://127.0.0.1:$port/cdn,http://127.0.0.1:$port/gcore,http://127.0.0.1:$port/testingcf" \
  PV_REPO="victorix1991/feeds-pub" PV_WAIT_PLAN="$plan" PV_TIME_SCALE="0.005" PV_TIMEOUT_MS="5000" \
  GITHUB_STEP_SUMMARY="$summary" \
    node "$VERIFY" --changed "$changed" --local "$TMP/tvbox.json" > "$log" 2>&1
  VERIFY_RC=$?
}

FAILS=0
fail() { echo "FAIL  $1: $2"; sed 's/^/      | /' "$3" 2>/dev/null; FAILS=$((FAILS + 1)); }
pass() { echo "PASS  $1: $2"; }

# ---- 用例 1：purge finished + fastly 一致 → exit 0 ----
{
  start_server "$TMP/port1" ok
  log="$TMP/c1.log"; sum="$TMP/c1.summary"
  run_verify "$PORT" "$sum" "$log" "tvbox.json tvbox-asm/CM_BJ.m3u"
  c="$(counts)"
  [ "$VERIFY_RC" -eq 0 ] && ok=1 || { ok=0; fail "c1" "rc=$VERIFY_RC(期望 0)" "$log"; }
  if [ "$ok" -eq 1 ] && grep -q '::warning::' "$log"; then ok=0; fail "c1" "不应有 ::warning::" "$log"; fi
  if [ "$ok" -eq 1 ] && ! grep -q '^OK: fastly tvbox.json sha256 matches local' "$log"; then ok=0; fail "c1" "缺 OK 行" "$log"; fi
  [ "$ok" -eq 1 ] && grep -q 'purge file=tvbox.json http=200 status=finished throttled=false' "$log" || { ok=0; fail "c1" "缺 tvbox.json purge 解析行" "$log"; }
  [ "$ok" -eq 1 ] && grep -q 'purge file=tvbox-asm/CM_BJ.m3u http=200 status=finished throttled=false' "$log" || { ok=0; fail "c1" "缺 CM_BJ.m3u purge 解析行" "$log"; }
  [ "$ok" -eq 1 ] && [ "$(count_of "$c" purge tvbox.json)" -eq 1 ] || { ok=0; fail "c1" "tvbox.json purge 次数=$(count_of "$c" purge tvbox.json)(期望 1)" "$log"; }
  [ "$ok" -eq 1 ] && [ "$(count_of "$c" fastly tvbox.json)" -eq 1 ] || { ok=0; fail "c1" "fastly 回读次数=$(count_of "$c" fastly tvbox.json)(期望 1，首轮即一致)" "$log"; }
  [ "$ok" -eq 1 ] && [ "$(count_of "$c" cdn tvbox.json)" -eq 0 ] && [ "$(count_of "$c" gcore tvbox.json)" -eq 0 ] && [ "$(count_of "$c" testingcf tvbox.json)" -eq 0 ] || { ok=0; fail "c1" "一致时不应多端点诊断" "$log"; }
  [ "$ok" -eq 1 ] && grep -q 'readback: \*\*OK\*\* fastly' "$sum" || { ok=0; fail "c1" "summary 缺 OK 行" "$sum"; }
  [ "$ok" -eq 1 ] && pass "c1-purge-finished+fastly-match" "rc=0，无 warning，purge=1，fastly 回读=1，无诊断"
  stop_server
}

# ---- 用例 2：purge throttled → ::warning:: + 不二次 purge → 到时限 rc=1 ----
{
  start_server "$TMP/port2" throttled
  log="$TMP/c2.log"; sum="$TMP/c2.summary"
  run_verify "$PORT" "$sum" "$log" "tvbox.json"
  c="$(counts)"
  ok=1
  [ "$VERIFY_RC" -eq 1 ] || { ok=0; fail "c2" "rc=$VERIFY_RC(期望 1)" "$log"; }
  grep -q '::warning::purge 未成功: file=tvbox.json throttled=true' "$log" || { ok=0; fail "c2" "缺 throttled ::warning::" "$log"; }
  grep -q '^purge file=tvbox.json http=200 status=finished throttled=true' "$log" || { ok=0; fail "c2" "缺 throttled 解析行" "$log"; }
  grep -q 'first purge throttled → 不重试' "$log" || { ok=0; fail "c2" "缺不重试说明（等缓存过期/freshness 回差）" "$log"; }
  [ "$(count_of "$c" purge tvbox.json)" -eq 1 ] || { ok=0; fail "c2" "purge 次数=$(count_of "$c" purge tvbox.json)(期望 1，不二次 purge)" "$log"; }
  [ "$(count_of "$c" fastly tvbox.json)" -eq 6 ] || { ok=0; fail "c2" "fastly 回读次数=$(count_of "$c" fastly tvbox.json)(期望 6=plan 长度)" "$log"; }
  grep -q '::warning::purge readback MISMATCH' "$log" || { ok=0; fail "c2" "缺 MISMATCH ::warning::" "$log"; }
  [ "$ok" -eq 1 ] && pass "c2-throttled-no-retry" "rc=1，throttled warning，purge=1（未二次），回读到时限"
  stop_server
}

# ---- 用例 3：fastly 始终旧 + 其余端点新 → ::warning:: 汇总含端点对照 + summary 表 → rc=1 ----
{
  start_server "$TMP/port3" stale
  log="$TMP/c3.log"; sum="$TMP/c3.summary"
  run_verify "$PORT" "$sum" "$log" "tvbox.json tvbox-asm/CM_JS.m3u"
  c="$(counts)"
  ok=1
  [ "$VERIFY_RC" -eq 1 ] || { ok=0; fail "c3" "rc=$VERIFY_RC(期望 1)" "$log"; }
  grep -q '::warning::purge readback MISMATCH: fastly tvbox.json 旧' "$log" || { ok=0; fail "c3" "缺 fastly 旧汇总 warning" "$log"; }
  grep -q '其余端点新: \[http://127.0.0.1:' "$log" || { ok=0; fail "c3" "warning 缺其余端点新" "$log"; }
  for ep in cdn gcore testingcf; do
    grep -q "^diag http://127.0.0.1:$PORT/$ep tvbox.json http=200 sha=.* match=true" "$log" || { ok=0; fail "c3" "缺 diag $ep match=true 行" "$log"; }
    [ "$(count_of "$c" "$ep" tvbox.json)" -eq 1 ] || { ok=0; fail "c3" "$ep 读次数=$(count_of "$c" "$ep" tvbox.json)(期望 1)" "$log"; }
  done
  grep -q '^readback\[0\] t=.* fastly tvbox.json http=200 sha=.* age=39901 xcache=HIT servedby=.* match=false' "$log" || { ok=0; fail "c3" "缺 fastly readback 行（sha/Age/X-Cache/X-Served-By）" "$log"; }
  # summary 多端点对照表：列顺序 | endpoint | http | sha12 | age | x-cache | vs local |（每张表紧跟自己的表头，用 awk 在“多端点对照”节内断言）
  awk '/^### 多端点对照/{f=1} f' "$sum" > "$sum.diag"
  grep -qF '**fastly 旧**；其余端点新: ' "$sum.diag" || { ok=0; fail "c3" "summary 多端点对照汇总行缺 fastly 旧" "$sum.diag"; }
  # 旧/新分类断言：summary 汇总行列出其余端点新为 cdn/gcore/testingcf 全部三端（fastly 旧不在“其余端点新”里）
  grep -qF "其余端点新: http://127.0.0.1:$PORT/cdn, http://127.0.0.1:$PORT/gcore, http://127.0.0.1:$PORT/testingcf；其余端点旧/失败: 无" "$sum.diag" || { ok=0; fail "c3" "summary 其余端点新 未完整列出 cdn/gcore/testingcf" "$sum.diag"; }
  for ep in cdn gcore testingcf; do
    grep -qE "^\| http://127\.0\.0\.1:$PORT/$ep \| 200 \| [0-9a-f]{12} \| 5 \| MISS \| 新\(一致\) \|$" "$sum" || { ok=0; fail "c3" "summary 缺 $ep 新 行" "$sum"; }
  done
  grep -qE "^\| [0-9]+ \| [0-9]+ \| 200 \| [0-9a-f]{12} \| 39901 \| HIT \| .* \| false \|$" "$sum" || { ok=0; fail "c3" "summary 缺 fastly 回读表行" "$sum"; }
  grep -q '\*\*fastly 旧\*\*；其余端点新: .*cdn.*gcore.*testingcf' "$sum" || { ok=0; fail "c3" "summary 缺 fastly 旧/其余新 汇总" "$sum"; }
  [ "$ok" -eq 1 ] && pass "c3-fastly-old-others-new" "rc=1，warning 汇总含端点对照，summary 表 fastly 旧 + cdn/gcore/testingcf 新"
  stop_server
}

# ---- 用例 4：changed 不含 tvbox.json → 跳过回读 rc=0 ----
{
  start_server "$TMP/port4" stale
  log="$TMP/c4.log"; sum="$TMP/c4.summary"
  run_verify "$PORT" "$sum" "$log" "tvbox-asm/CM_BJ.m3u tvbox/state.json"
  c="$(counts)"
  ok=1
  [ "$VERIFY_RC" -eq 0 ] || { ok=0; fail "c4" "rc=$VERIFY_RC(期望 0)" "$log"; }
  grep -q '^skip readback: changed 不含 tvbox.json' "$log" || { ok=0; fail "c4" "缺跳过回读日志" "$log"; }
  grep -q 'purge file=tvbox-asm/CM_BJ.m3u http=200 status=finished throttled=false' "$log" || { ok=0; fail "c4" "缺 CM_BJ.m3u purge 行" "$log"; }
  [ "$(count_of "$c" fastly tvbox.json)" -eq 0 ] || { ok=0; fail "c4" "fastly 回读次数=$(count_of "$c" fastly tvbox.json)(期望 0)" "$log"; }
  [ "$(count_of "$c" purge tvbox-asm/CM_BJ.m3u)" -eq 1 ] || { ok=0; fail "c4" "CM_BJ.m3u purge 次数非 1" "$log"; }
  [ "$(count_of "$c" purge tvbox.json)" -eq 0 ] || { ok=0; fail "c4" "不应 purge tvbox.json" "$log"; }
  grep -q 'state.json' "$log" && grep -q 'purge file=tvbox/state.json' "$log" && { ok=0; fail "c4" "state.json 不应被 purge" "$log"; }
  grep -q 'skipped readback' "$sum" || { ok=0; fail "c4" "summary 缺 skipped readback" "$sum"; }
  [ "$ok" -eq 1 ] && pass "c4-no-tvbox-json-skip" "rc=0，跳过回读，fastly 回读=0"
  stop_server
}

# ---- 用例 5：首轮 finished 未 throttled、fastly 始终旧 → 恰二次 purge 一次 → rc=1 ----
{
  start_server "$TMP/port5" stale
  log="$TMP/c5.log"; sum="$TMP/c5.summary"
  run_verify "$PORT" "$sum" "$log" "tvbox.json"
  c="$(counts)"
  ok=1
  [ "$VERIFY_RC" -eq 1 ] || { ok=0; fail "c5" "rc=$VERIFY_RC(期望 1)" "$log"; }
  [ "$(count_of "$c" purge tvbox.json)" -eq 2 ] || { ok=0; fail "c5" "tvbox.json purge 次数=$(count_of "$c" purge tvbox.json)(期望 2：首轮+二次各一次)" "$log"; }
  grep -q '^readback\[2\] .* match=false' "$log" && grep -q '^still mismatched at ~.* → 二次 purge tvbox.json（仅一次）' "$log" || { ok=0; fail "c5" "缺二次 purge 日志（应在 ~70s 即 readback[3] 之前，首次不一致后、第 3 次后仍不一致时触发）" "$log"; }
  # 二次 purge 必须在 readback[3]（plan 第 4 点=70s）之前、readback[2]（40s）之后：日志顺序检查
  awk '/^readback\[2\]/{r2=NR} /^still mismatched/{sm=NR} /^purge \(retry\)/{rp=NR} /^readback\[3\]/{r3=NR} END{exit !(r2<sm && sm<rp && rp<r3)}' "$log" || { ok=0; fail "c5" "二次 purge 不在 readback[2] 之后、readback[3] 之前（70s 阈值）" "$log"; }
  grep -q '^purge (retry) file=tvbox.json http=200 status=finished throttled=false' "$log" || { ok=0; fail "c5" "缺二次 purge status/throttled 解析行" "$log"; }
  [ "$(count_of "$c" fastly tvbox.json)" -eq 6 ] || { ok=0; fail "c5" "fastly 回读次数=$(count_of "$c" fastly tvbox.json)(期望 6)" "$log"; }
  [ "$(count_of "$c" cdn tvbox.json)" -eq 1 ] || { ok=0; fail "c5" "cdn 诊断次数非 1" "$log"; }
  grep -q '| tvbox.json (retry) | 200 | finished | false |' "$sum" || { ok=0; fail "c5" "summary 缺二次 purge 行" "$sum"; }
  [ "$ok" -eq 1 ] && pass "c5-second-purge-once" "rc=1，首轮+二次 purge 共 2 次且只一次，到时限诊断"
  stop_server
}

# ---- 用例 6：默认基址（不设 PV_*_BASE）构造出的 URL 必须可解析且带 https://（防禁用 URL 回归）----
# 复现 2026-12-24 18:38 CST 实跑问题：DEFAULT_DIAG_BASES 是裸主机名 → new URL() 报 Failed to parse URL。
# 用 --print-urls 让脚本自己不联网只打 URL，再由 node 用真实 URL 解析器断言。
{
  log="$TMP/c6.log"
  ok=1
  ok6b=1
  # 环境显式清空 PV_*_BASE / PV_REPO，确保走默认值
  env -u PV_DIAG_BASES -u PV_PURGE_BASE -u PV_FASTLY_BASE -u PV_REPO \
    node "$VERIFY" --print-urls > "$log" 2>&1
  rc6=$?
  [ "$rc6" -eq 0 ] || { ok=0; fail "c6" "--print-urls rc=$rc6(期望 0)" "$log"; }
  # 默认三诊断 URL：可被 URL 解析、protocol=https:、host 分别 cdn/gcore/testingcf.jsdelivr.net
  node -e '
    const fs=require("fs");
    const lines=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n/);
    const urls=lines.filter(l=>l.startsWith("url ")).map(l=>{const [_,kind,...rest]=l.split(" "); return {kind,url:rest.join(" ")};});
    const purge=urls.find(u=>u.kind==="purge"); const fastly=urls.find(u=>u.kind==="fastly");
    const diag=urls.filter(u=>u.kind==="diag");
    const errs=[];
    const parse=(u)=>{try{return new URL(u)}catch(e){errs.push("unparseable "+u+": "+e.message);return null}};
    if(!purge) errs.push("missing purge url"); else { const p=parse(purge.url); if(p && (p.protocol!=="https:"||p.host!=="purge.jsdelivr.net")) errs.push("purge url bad: "+purge.url); }
    if(!fastly) errs.push("missing fastly url"); else { const p=parse(fastly.url); if(p && (p.protocol!=="https:"||p.host!=="fastly.jsdelivr.net")) errs.push("fastly url bad: "+fastly.url); }
    const wantHosts=["cdn.jsdelivr.net","gcore.jsdelivr.net","testingcf.jsdelivr.net"];
    if(diag.length!==3) errs.push("diag url count="+diag.length+"(expect 3)");
    wantHosts.forEach((h,i)=>{ const d=diag[i]; if(!d) return; const p=parse(d.url); if(p && (p.protocol!=="https:"||p.host!==h)) errs.push("diag["+i+"] bad: "+d.url+" (want host "+h+")"); });
    if(errs.length){ console.error(errs.join("\n")); process.exit(1); }
    console.log("default urls ok: purge="+purge.url+" fastly="+fastly.url+" diag="+diag.map(d=>d.url).join(" , "));
  ' "$log" >> "$TMP/c6.assert" 2>&1 || { ok=0; fail "c6" "默认基址 URL 断言失败（见下）" "$TMP/c6.assert"; }
  [ -f "$TMP/c6.assert" ] && sed 's/^/      | /' "$TMP/c6.assert"
  # 裸主机名覆盖 → 自动补 https://；已带 http:// 的原样保留（假服务不受影响）
  log2="$TMP/c6b.log"
  PV_DIAG_BASES="cdn.jsdelivr.net,http://127.0.0.1:9/cdn" PV_PURGE_BASE="purge.jsdelivr.net" PV_FASTLY_BASE="http://127.0.0.1:9/fastly" \
    node "$VERIFY" --print-urls > "$log2" 2>&1
  rc6b=$?
  [ "$rc6b" -eq 0 ] || { ok6b=0; fail "c6b" "裸主机名覆盖 --print-urls rc=$rc6b(期望 0)" "$log2"; }
  node -e '
    const fs=require("fs");
    const lines=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n/);
    const urls=lines.filter(l=>l.startsWith("url ")).map(l=>{const [_,kind,...rest]=l.split(" "); return {kind,url:rest.join(" ")};});
    const errs=[];
    const parse=(u)=>{try{return new URL(u)}catch(e){errs.push("unparseable "+u+": "+e.message);return null}};
    const p=urls.find(u=>u.kind==="purge"); if(!p||parse(p.url)?.host!=="purge.jsdelivr.net"||parse(p.url)?.protocol!=="https:") errs.push("purge bare host not normalized: "+(p&&p.url));
    const f=urls.find(u=>u.kind==="fastly"); if(!f||parse(f.url)?.origin!=="http://127.0.0.1:9") errs.push("fastly http:// not preserved: "+(f&&f.url));
    const d=urls.filter(u=>u.kind==="diag"); if(d.length!==2) errs.push("diag count="+d.length+"(expect 2)");
    if(d[0]&&(parse(d[0].url)?.protocol!=="https:"||parse(d[0].url)?.host!=="cdn.jsdelivr.net")) errs.push("bare diag host not normalized: "+d[0].url);
    if(d[1]&&parse(d[1].url)?.origin!=="http://127.0.0.1:9") errs.push("http diag not preserved: "+d[1].url);
    if(errs.length){ console.error(errs.join("\n")); process.exit(1); }
    console.log("override urls ok: purge="+p.url+" fastly="+f.url+" diag="+d.map(x=>x.url).join(" , "));
  ' "$log2" >> "$TMP/c6.assert" 2>&1 || { ok6b=0; fail "c6b" "裸主机名覆盖 URL 断言失败" "$TMP/c6.assert"; }
  if [ "$ok" -eq 1 ] && [ "$ok6b" -eq 1 ]; then
    pass "c6-default-bases-have-scheme" "默认三诊断 URL 可解析、https:// cdn/gcore/testingcf.jsdelivr.net；裸主机名覆盖自动补 https://，http:// 原样保留"
  fi
}

if [ "$FAILS" -ne 0 ]; then
  echo "SELFTEST FAILED: $FAILS check(s)"
  exit 1
fi
echo "SELFTEST OK: 6/6 cases passed"
exit 0
