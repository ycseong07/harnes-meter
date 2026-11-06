# 설치 / 훅 설정 가이드

요구사항: Node 24+ (`.ts` 직접 실행, `node:sqlite`). 이 저장소는 Node 26.4에서 검증했다.

```sh
cd /path/to/harness-meter && npm install && npm test   # 11 pass
```

아래 예시의 `/ABS` 자리에는 이 저장소의 절대경로를 넣는다. DB 위치는 `HARNESS_METER_DB`, 포트는 `HARNESS_METER_PORT`(기본 4318)로 바꿀 수 있다.

## 1. 훅 등록 (`~/.claude/settings.json`)

8개 이벤트 전부에 같은 커맨드를 건다. 훅은 실패해도 세션을 막지 않는다 (항상 exit 0, 에러는 `~/.harness-meter/hook-errors.log`에 남김).

```json
{
  "hooks": {
    "SessionStart":     [{ "hooks": [{ "type": "command", "command": "node /ABS/src/hook-cli.ts" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node /ABS/src/hook-cli.ts" }] }],
    "PreToolUse":       [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node /ABS/src/hook-cli.ts" }] }],
    "PostToolUse":      [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node /ABS/src/hook-cli.ts" }] }],
    "SubagentStop":     [{ "hooks": [{ "type": "command", "command": "node /ABS/src/hook-cli.ts" }] }],
    "PreCompact":       [{ "hooks": [{ "type": "command", "command": "node /ABS/src/hook-cli.ts" }] }],
    "Stop":             [{ "hooks": [{ "type": "command", "command": "node /ABS/src/hook-cli.ts" }] }],
    "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "node /ABS/src/hook-cli.ts" }] }]
  }
}
```

- 툴 호출마다 node가 한 번씩 뜬다 (수십 ms). Stop 계열 이벤트에서는 transcript 전체를 다시 파싱하는데, 수 MB 세션 기준 100ms 안팎이다.
- 훅 설정 자체도 settings.json에 들어 있으므로 config_hash에 포함된다. 비교할 설정들에 훅을 똑같이 걸어 두면 비교에는 영향이 없다.

## 2. OpenTelemetry → 수신 엔드포인트

같은 settings.json에 넣는다 (`env` 블록). 셸 env로 줘도 된다.

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4318"
  }
}
```

수신기는 `node /ABS/src/cli.ts serve`로 상시 띄워 두는 것을 권장한다. MCP 서버도 시작할 때 같은 포트를 열려고 시도하지만(이미 열려 있으면 그냥 넘어감), 그 경우 MCP 서버가 뜨기 전에 보낸 텔레메트리는 유실될 수 있다.
protobuf는 받지 않는다. `http/json`이 필수다.

## 3. MCP 서버 등록

```sh
claude mcp add harness-meter -s user -- node /ABS/src/server.ts
```

| 툴 | 용도 |
|---|---|
| `record_event` | `kind=hook` 훅 페이로드 기록 / `kind=run` 실험 태그 `{session_id, task_id, run_id?, label?}` / `kind=transcript` `{path}` 또는 `{all:true}` 백필 |
| `get_session_summary` | 세션 요약 (기본값은 가장 최근 세션). 4개 토큰 타입, 캐시 히트율, 비용(추정), 턴 롤업, compaction, 훅 기반 활동, 고정 오버헤드·귀속, 파서·OTel 검증 |
| `compare_configs` | task별·config별 통계 (n / mean / median / variance / sd / 95% CI) |
| `export_json` | 세션 또는 task 결과를 JSON 파일로 저장 |
| `start_dashboard` | `http://127.0.0.1:4318` 대시보드 URL 반환 |

참고: MCP 서버 자신의 툴 스키마도 하네스 오버헤드에 들어간다 (`mcp:harness-meter` 요소로 측정됨). 순수 비교가 목적이면 비교 대상 설정 모두에 똑같이 등록하거나, 아예 빼고 CLI를 쓴다.

## 4. 사용

```sh
node /ABS/src/cli.ts ingest --all            # ~/.claude/projects 전체 백필 (1,266개 세션 약 6초)
node /ABS/src/cli.ts serve                   # 대시보드 + JSON API + OTLP
node /ABS/src/cli.ts summary <session_id>
node /ABS/src/cli.ts compare <task_id>
```

JSON API: `/api/sessions`, `/api/session/<id>`, `/api/session/<id>/attribution`, `/api/compare?task_id=`, `/api/health`. 127.0.0.1에만 바인딩한다.

## 5. 실험 실행 예 (V5 재현성 포함)

```sh
for i in 1 2 3 4 5; do
  HARNESS_TASK_ID=fix-bug-42 HARNESS_RUN_ID=configA-$i claude -p "<같은 태스크 프롬프트>" --output-format json > /dev/null
done
node /ABS/src/cli.ts repro-check fix-bug-42    # 고정 오버헤드 편차 ≤1%, 2회차부터 cache_read>0 → exit 0
```

설정 B로 바꿔 같은 task_id로 반복하면 `compare_configs`에 config_hash별로 줄이 따로 생긴다. 워밍업 1회는 따로 해석한다 (DESIGN.md §6).

## 6. 외부 근거 검증

- **count_tokens (V2)**: `ANTHROPIC_API_KEY=... node /ABS/src/cli.ts measure-overhead <session_id>`. 요소별로 추정치와 실측치를 표로 보여주고 `token_counts`에 저장한다. 이후 귀속 계산은 실측치를 쓴다. 요소 수만큼 API 호출이 나가지만 count_tokens는 무료다 (rate limit만 적용).
- **Admin 사용량 대조 (V4)**: API 키로 과금되는 조직에서만 쓸 수 있다. 응답 필드명은 확인 필요.
  ```sh
  curl -s "https://api.anthropic.com/v1/organizations/usage_report/messages?starting_at=2026-11-01T00:00:00Z&ending_at=2026-11-02T00:00:00Z&group_by[]=model&bucket_width=1d" \
    -H "x-api-key: $ANTHROPIC_ADMIN_KEY" -H "anthropic-version: 2023-06-01" > usage.json
  node /ABS/src/cli.ts reconcile-usage usage.json 2026-11-01T00:00:00Z 2026-11-02T00:00:00Z
  ```
  해당 키를 측정 대상 세션만 쓰고 있어야 대조가 의미 있다.

## 7. 단가 갱신

비용은 조회할 때마다 계산하므로, 새 행을 추가하기만 하면 그 시점 이후의 호출부터 새 단가가 적용된다.

```sh
sqlite3 ~/.harness-meter/meter.db "INSERT INTO prices VALUES ('claude-opus-5-5','2027-01-01',0, 4,20,5,8,0.2,'pricing page 2027-01-01')"
```

## 8. 개인정보

DB에는 프롬프트 원문(transcript 원본), 설정 파일 원문, OTel 리소스 속성(이메일, 조직 ID)이 저장된다. 로컬 전용이고 외부로 보내지 않는다.
골든 픽스처(`test/fixtures`)에서는 이메일과 계정 ID를 지웠고, compaction 픽스처는 텍스트를 지운 발췌본이다 (`scripts/strip-fixture.mjs`).
