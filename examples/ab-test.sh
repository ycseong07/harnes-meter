#!/usr/bin/env bash
# A/B experiment: same prompt, two harness configs, N measured runs each (+1 warm-up per config).
#   A = project without CLAUDE.md
#   B = same project + a 200-line CLAUDE.md
# Prereq: `node src/cli.ts serve` running (OTLP + dashboard on :4318).
# Usage: examples/ab-test.sh [runs_per_config=3]
set -euo pipefail
N=${1:-3}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PORT=${HARNESS_METER_PORT:-4318}
TASK=ab-$(date +%m%d-%H%M%S)
WORK=$(mktemp -d)/proj && mkdir -p "$WORK" && cd "$WORK"
PROMPT="Run the bash command 'echo hi' and reply with its output only."

curl -sf "localhost:$PORT/api/health" >/dev/null || { echo "start the server first: node $ROOT/src/cli.ts serve"; exit 1; }
export CLAUDE_CODE_ENABLE_TELEMETRY=1 OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp \
  OTEL_EXPORTER_OTLP_PROTOCOL=http/json OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:$PORT \
  OTEL_METRIC_EXPORT_INTERVAL=1000 OTEL_LOGS_EXPORT_INTERVAL=1000

run_config() { # $1 = config label
  for i in $(seq 0 "$N"); do
    # run 0 is the cache warm-up: tagged under a separate task so it stays out of the comparison stats
    local task=$TASK; [ "$i" = 0 ] && task=$TASK-warmup
    HARNESS_TASK_ID=$task HARNESS_RUN_ID=$1-$i HARNESS_RUN_LABEL=$1 \
      claude -p "$PROMPT" --model haiku --settings "$ROOT/examples/try-settings.json" \
      --allowedTools "Bash(echo:*)" --output-format json > /dev/null
    echo "  $1 run $i done"
  done
}

echo "task=$TASK  project=$WORK"
echo "[A] no CLAUDE.md"; run_config A
for i in $(seq 1 200); do echo "- Rule $i: prefer small, reviewable diffs and explain any trade-off before changing behavior."; done > CLAUDE.md
echo "[B] + CLAUDE.md (200 lines)"; run_config B

sleep 3 # let the last OTel export land
node "$ROOT/src/cli.ts" repro-check "$TASK" || true
node "$ROOT/src/cli.ts" compare "$TASK" | node -e '
const c = JSON.parse(require("fs").readFileSync(0, "utf8"));
console.table(c.groups.map(g => ({ config: g.config_hash, label: g.runs[0].label, n: g.stats.cost_usd_est.n,
  cost_median: g.stats.cost_usd_est.median, cost_ci95: JSON.stringify(g.stats.cost_usd_est.ci95?.map(x => +x.toFixed(6))),
  fixed_overhead: g.stats.fixed_overhead_tokens_est.median, call1_prompt: g.stats.first_call_prompt_tokens.median,
  hit_rate: g.stats.cache_hit_rate.mean?.toFixed(3) })));
console.log("costs are ESTIMATES");'
echo "dashboard: http://127.0.0.1:$PORT  (Config comparison section, task $TASK)"
