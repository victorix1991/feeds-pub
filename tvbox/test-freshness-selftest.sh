#!/usr/bin/env bash
# tvbox-freshness 本地自检（不联网，零密钥）。
# 用本地假文件喂 --raw/--fastly、固定 --now、--retry-delay 0、假 probe（at 新鲜），断言退出码与 result 三态字样：
#   1) 一致 → GREEN  rc=0
#   2) 不一致 + raw 提交年龄 5h（<=12.5h）→ YELLOW 黄 ::warning:: rc=0
#   3) 不一致 + raw 提交年龄 13h（>12.5h）→ RED 红 ::error:: rc=1
#   4) 不一致 + 缺 --raw-commit-epoch → RED（无法判回差）rc=1
# 任一例不符 → exit 非 0。
# 用法：bash tvbox/test-freshness-selftest.sh   （在仓根或任意目录均可）
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
CHECK="$SCRIPT_DIR/check-freshness.mjs"

# 固定当前时间（2026-12-24T10:07:00Z，与 Muse 核实据同一时刻）；probe at 设为其前 14min（新鲜，<26h）
NOW_ISO="2026-12-24T10:07:00Z"
NOW_EPOCH=$(date -u -d "$NOW_ISO" +%s)
PROBE_AT="2026-12-24T09:53:00Z"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

printf '{"at":"%s","results":{},"deep":{"at":"%s"}}\n' "$PROBE_AT" "$PROBE_AT" > "$TMP/probe.json"
printf '{"raw":"v1","sites":[]}\n' > "$TMP/raw.json"
printf '{"raw":"v2-cached","sites":[]}\n' > "$TMP/fastly.json"

FAILS=0

# run_case <name> <expect_rc> <expect_result> <expect_substr> -- <extra args...>
run_case() {
  local name="$1" expect_rc="$2" expect_result="$3" expect_substr="$4"; shift 4
  local log="$TMP/$name.log"
  node "$CHECK" "$@" > "$log" 2>&1
  local rc=$?
  local ok=1 why=""
  if [ "$rc" -ne "$expect_rc" ]; then ok=0; why="$why rc=$rc(期望 $expect_rc)"; fi
  if ! grep -q "result=$expect_result\b" "$log"; then ok=0; why="$why 缺 result=$expect_result"; fi
  if [ -n "$expect_substr" ] && ! grep -qF "$expect_substr" "$log"; then ok=0; why="$why 缺字样『$expect_substr』"; fi
  if [ "$ok" -eq 1 ]; then
    echo "PASS  $name: rc=$rc result=$expect_result"
  else
    echo "FAIL  $name:$why"
    sed 's/^/      | /' "$log"
    FAILS=$((FAILS + 1))
  fi
}

EPOCH_5H=$((NOW_EPOCH - 5 * 3600))
EPOCH_13H=$((NOW_EPOCH - 13 * 3600))

# 1) 一致 → 绿
run_case "green-match" 0 GREEN "" \
  --probe "$TMP/probe.json" --raw "$TMP/raw.json" --fastly "$TMP/raw.json" \
  --now "$NOW_ISO" --max-age-h 26 --retry-delay 0 --mismatch-red-after-h 12.5

# 2) 不一致 + raw 年龄 5h → 黄 ::warning:: rc=0
run_case "yellow-5h" 0 YELLOW "::warning::" \
  --probe "$TMP/probe.json" --raw "$TMP/raw.json" --fastly "$TMP/fastly.json" \
  --now "$NOW_ISO" --max-age-h 26 --retry-delay 0 \
  --raw-commit-epoch "$EPOCH_5H" --mismatch-red-after-h 12.5

# 3) 不一致 + raw 年龄 13h → 红 ::error:: rc=1
run_case "red-13h" 1 RED "::error::" \
  --probe "$TMP/probe.json" --raw "$TMP/raw.json" --fastly "$TMP/fastly.json" \
  --now "$NOW_ISO" --max-age-h 26 --retry-delay 0 \
  --raw-commit-epoch "$EPOCH_13H" --mismatch-red-after-h 12.5

# 4) 不一致 + 缺 --raw-commit-epoch → 红（无法判回差，不许默认黄）rc=1
run_case "red-no-epoch" 1 RED "无法判回差" \
  --probe "$TMP/probe.json" --raw "$TMP/raw.json" --fastly "$TMP/fastly.json" \
  --now "$NOW_ISO" --max-age-h 26 --retry-delay 0 --mismatch-red-after-h 12.5

if [ "$FAILS" -ne 0 ]; then
  echo "SELFTEST FAILED: $FAILS case(s)"
  exit 1
fi
echo "SELFTEST OK: 4/4 cases passed"
exit 0
