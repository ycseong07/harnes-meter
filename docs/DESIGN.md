# Harness Meter 설계 문서

목표: Claude Code 하네스 설정(설정 파일, CLAUDE.md, 스킬, 에이전트, MCP, 훅)이 바뀔 때 **비용과 토큰이 얼마나 달라지는지 측정**한다.
로그 뷰어가 아니라 측정 도구로 설계했다. 그래서 모든 수치에는 정의, 출처, 검증 방법이 붙는다.
원천 포맷은 [SCHEMA.md](SCHEMA.md)에 실측한 내용 그대로 정리했다.

## 1. 데이터 흐름

```
Claude Code ──hooks(stdin JSON)──► src/hook-cli.ts ──► hook_events (append-only, 원본 그대로)
     │                                   ├─ SessionStart: config 스냅샷 + config_hash, HARNESS_* env → runs
     │                                   └─ Stop/SubagentStop/PreCompact/SessionEnd: transcript 재수집
     ├──transcript jsonl─────────────► src/ingest.ts ──► transcript_records(원본) → api_calls → turns/sessions
     └──OTLP http/json :4318─────────► src/otlp.ts   ──► otel_api_requests, otel_metric_points
                                                         │
MCP(stdio) src/server.ts / 대시보드 src/http.ts ◄── src/analysis.ts (비용·롤업·귀속·검증·통계는 조회 시점에 계산)
```

저장소는 SQLite 파일 하나(`~/.harness-meter/meter.db`, WAL 모드)다. 훅 프로세스와 MCP 서버가 동시에 쓴다.
런타임 의존성은 `@modelcontextprotocol/sdk`, `zod`, `@anthropic-ai/sdk`(count_tokens 전용) 세 개뿐이다. Node 24+에서 `.ts`를 빌드 없이 실행하고 `node:sqlite`를 쓴다.

## 2. 저장 스키마 (3층)

| 층 | 테이블 | 키 | 내용 |
|---|---|---|---|
| **events** | `hook_events` | autoinc | 훅 stdin 원문 `raw` + 조회용 컬럼(session_id, event, prompt_id, tool_name, tool_use_id, agent_id). INSERT만 한다 |
| | `transcript_records` | (file, line_no) | transcript의 모든 줄 원문, `parse_ok`. 미지 필드도 여기 원문으로 남는다 |
| | `otel_api_requests` | request_id | OTel api_request 이벤트 (4개 토큰 타입 + cost_usd + 원문) |
| | `otel_metric_points` | autoinc | token.usage / cost.usage 데이터포인트 + temporality |
| **api_calls** | `api_calls` | request_id | **API 호출 1건 = 1행.** input / output / cache_creation(5m, 1h) / cache_read / thinking, model, query_source, shape_hash, prompt_id(턴), agent_id(서브에이전트) |
| **turns / sessions** | `turns` | (session_id, prompt_id) | 턴 순서, meta 여부, 프롬프트 미리보기, **compaction 플래그**, preTokens |
| | `sessions` | session_id | 경로, 버전, **파서 지표**(lines_total, lines_bad_json, records_unknown_type, assistant_missing_usage) |
| config | `blobs`, `config_snapshots`, `session_configs` | sha / config_hash | 설정 파일 원문(내용 주소화), 매니페스트, 세션→config_hash |
| 실험 | `runs` | session_id | run_id, task_id, label |
| 오버헤드 | `harness_elements`, `shapes`, `token_counts` | | 메시지로 주입된 하네스 요소(기간 포함), 요청 shape(system + tools), count_tokens 실측값 |
| 가격 | `prices` | (model, effective_from, min_prompt_tokens) | **단가 이력**. 비용은 저장하지 않고 조회할 때마다 계산한다 |
| 파서 | `unknown_fields` | (record_type, field) | 처음 보는 타입·필드와 등장 횟수 |

JSON 내보내기(`export_json`)는 이 테이블들 위에 얹은 뷰일 뿐이고, 원천 데이터가 아니다.

## 3. 지표 정의

- **토큰**: API 호출 단위로 4가지 타입을 나눠 저장한다. prompt_tokens = input + cache_creation + cache_read.
- **캐시 히트율(1급 지표)** = cache_read / (input + cache_creation + cache_read). 호출 단위로 계산하고 턴·세션·실험 그룹 단위로 합산한다.
- **비용(추정치)**:
  - C1. 호출 시각에 유효한 가장 최근 `prices` 행을 쓰고, 그중 prompt 크기 구간(`min_prompt_tokens`)이 맞는 행을 고른다. 예: haiku-5-5는 100K 초과 구간이 따로 있다.
  - C2. cache_creation은 5m/1h 분할값으로 나눠 과금한다. 분할값이 없는 옛 기록은 5m으로 간주한다 (확인 필요).
  - 화면과 JSON에는 `cost_note: ESTIMATED`가 항상 붙는다. 단가를 바꾸면(행 추가) 과거 세션도 즉시 다시 계산된다.
  - 시드 단가의 출처는 claude-api 스킬의 모델 표(2026-10-06 캐시)다. haiku-5-5 단가는 OTel `cost_usd`와 소수점 끝자리까지 일치해서 확인됐다.
- **턴 롤업**: 턴 = promptId. 서브에이전트 호출은 부모 턴에 합산하고, 결과는 `main` / `subagents` / `total`로 나눠 보여준다.
- **compaction**: 경계가 나온 시점의 턴에 플래그를 붙인다 (`compact_boundary` 또는 훅 `PreCompact`). compaction 요약 호출 자체는 transcript에 없다는 점에 주의 (SCHEMA §1.5).
- **완료 시간 `duration_s`** = 세션 transcript(main + 서브에이전트) 기록의 최소~최대 `timestamp` 차이. 대화형 세션에서는 사용자를 기다린 시간도 포함되므로 `claude -p` 실험 실행에서 의미가 있다. `compare_configs`의 `stats.duration_s.p95`가 실행들의 P95 완료 시간이다. `sessions.last_ts`는 마지막으로 처리한 파일의 마지막 기록이라 최대 시각이 아닐 수 있어서 쓰지 않는다.
- **Tool Call Validity** = (tool_use 수 − InputValidationError 결과 수) ÷ tool_use 수. tool_use는 id로 dedup한다. Claude Code는 스키마에 맞지 않는 호출을 실행 전에 거절하고 `is_error:true`, `<tool_use_error>InputValidationError: …`를 남긴다(실제 세션에서 확인). 실행 실패(`Exit code 1` 등)는 `tool_errors`로만 센다.
- **TTFT / TPOT**: OTel `api_request`의 `ttft_ms`, `duration_ms`로 호출마다 계산한다. TPOT = (duration_ms − ttft_ms) ÷ (output_tokens − 1), output_tokens ≤ 1인 호출은 뺀다. 세션별 중앙값과 P95(nearest-rank)를 낸다. OTel이 없는 세션은 `null`이다.
- **활동 (스킬/에이전트/MCP/훅)**: **훅 이벤트 스트림에서만 도출한다.** transcript의 `attribution*` 필드는 Claude Code 자체의 귀속 정보라서 참고용으로 `api_calls.attribution`에 저장만 한다.

## 4. 고정 오버헤드와 귀속 규칙

### 4.1 하네스 요소

| 출처 | 요소 | 존재 구간 |
|---|---|---|
| `api-request-shape` | 툴 정의 1개 (`tool_def`), MCP 서버별 툴 묶음 (`mcp_tool_defs`), system 블록 1개 (`system_prompt`) | 그 shape_hash를 쓴 호출 |
| rendered attachment | skill_listing, deferred_tool_listing, mcp_instructions, agent_listing, claude_md, hook_context, skill_body, harness_misc | 주입 시각부터 같은 scope(main 또는 agentId)의 다음 compact_boundary 전까지 |
| Skill 결과 (meta user) | skill_body (SKILL.md 본문) | 위와 같음 |

### 4.2 규칙

- **A1 (존재)**: 위 표의 구간 정의에 따라, 호출 c마다 프롬프트에 들어 있는 요소 집합 E(c)를 정한다.
- **A2 (크기)**: 요소의 토큰 수는 `token_counts`(공식 count_tokens 실측, 모델별)에 값이 있으면 그 값을 쓴다. 없으면 `ceil(chars / 3.5)`를 쓰고 `method=estimate`로 표시한다.
- **A3 (위치)**: 프롬프트 렌더 순서는 tools → system → messages다. 캐시는 prefix 기준이므로 한 호출의 prompt는 [cache_read | cache_creation | input] 순서의 연속 구간으로 본다.
  - tools/system 요소, 그리고 직전 호출(같은 scope)에도 있던 메시지 요소는 "prefix 적격"이다. read → write → input 예산 순서로 배정한다.
  - 새로 주입된 메시지 요소는 write → input 순서로 배정한다. 새 내용은 캐시에서 읽힐 수 없기 때문이다.
- **A4 (비용)**: 배정된 토큰 × 그 호출의 해당 버킷 실단가(그 호출의 버킷 비용 ÷ 버킷 토큰)를 그 요소의 비용으로 잡는다. 5m/1h 혼합도 호출별로 반영된다.
- **A5 (보존)**: 한 호출 안에서 하네스 + 대화 = prompt_tokens가 항상 성립한다 (테스트로 고정). 추정 크기가 예산을 넘으면 넘친 만큼을 `unallocatable_estimate_tokens`로 따로 보고하고, 대화 몫을 음수로 만들지 않는다.
- **A6 (합산)**: 요소별 attributed_tokens·비용 = Σ_c 배정값. "요소 X가 이후 호출의 input 토큰을 얼마나 올렸나"는 이 값으로 답한다. 대화 몫("conversation + unexplained")은 남은 값이다.
- **F1 (고정 오버헤드)**: 첫 main 호출의 E(c) 합계(추정 또는 실측)다. 실측 비교값으로 첫 호출의 prompt_tokens와 cache_read를 함께 보여준다.

### 4.3 알려진 한계

- chars/3.5 추정은 실측보다 작게 나온다. 프로브에서 하네스 추정 30.9K, 첫 호출 prompt 42.1K였고 사용자 프롬프트는 약 40토큰이었다. 차이는 대부분 추정 오차와 모델링하지 않은 프레이밍 토큰이다. 그래서 `measure-overhead`(V2) 실행을 권장한다.
- `api-request-shape`가 없는 옛 버전 호출(백필의 58%)은 tools/system 요소를 귀속할 수 없다. 이 건수는 `calls_without_shape`로 노출된다.
- deferred 툴이 ToolSearch로 로드되면 `api-request-blob`에 `tool_addition`으로 들어가는데, 이 비용은 아직 귀속하지 않는다 (확인 필요).
- 첫 요청 하나를 같은 내용으로 재시도하면 새 요소도 read로 과금될 수 있다. 이 경우 A3는 그 비용을 write로 과대 배정한다.

## 5. 검증 계획

| ID | 무엇과 대조하나 | 단위 | 목표 | 현재 결과 |
|---|---|---|---|---|
| **V1** 골든 픽스처 | transcript 원문에서 손으로 센 requestId별 4개 토큰 값, 그리고 외부 `claude -p` 결과의 `modelUsage`·`total_cost_usd` | 호출 / 세션 | 토큰 완전 일치, 비용 오차 < 1e-9 USD | **통과** (`test/meter.test.ts`, 11개 테스트) |
| **V2** count_tokens | 요소별 추정치 vs 공식 `messages.countTokens` | 요소 | 차이를 보고하고, 실측값이 추정치를 대체 | 구현만 함. 이 머신에 API 키가 없어서 **미실행** |
| **V3** transcript vs OTel | `request_id`로 조인해 4개 타입 일치율. metric 합계 대조. 비용은 Claude Code 자체 `cost_usd`와 대조 | 세션별 지표 | 일치율 100%, 비용 오차 ≤ 0.01% | **통과**: 프로브 6/6, e2e 3개 세션 모두 100%, 비용 오차 0% |
| **V4** Console/Admin 사용량 | Admin API `usage_report/messages` JSON vs `api_calls` 합계 (모델별, 기간) | 모델 × 기간 | 토큰 타입별 오차 ≤ 1% | 구현만 함 (`reconcile-usage`). 이 계정은 **Team 구독(OTel `anthropic.plan=team`)이라 Console 청구에 잡히지 않아 대조할 대상이 없다**. API 키로 과금되는 조직에서만 의미가 있다. 응답 필드명은 확인 필요 |
| **V5** 재현성 | 같은 task·config 반복 실행 | 실험 | 고정 오버헤드와 첫 호출 prompt의 편차 ≤ 1%, 2회차부터 첫 호출 cache_read > 0 | **통과**: haiku 3회 실행, 40,490/40,490/40,490 토큰, 2·3회차 cache_read 40,488 |
| **V6** 파서 건강도 | 전체 백필 | 세션별 / 전체 | 실패율 노출 | 1,266개 세션, 123,154줄, JSON 실패 0, 미지 타입 레코드 124건 (원본 보존) |

V4를 대신하는 외부 근거: 구독 환경에서는 Claude Code 자신이 계산한 비용(OTel `cost_usd`, `claude -p`의 `total_cost_usd`)이 이 도구의 단가 테이블과 독립적인 기준이다. V3이 이걸로 대조한다.

## 6. 실험 방법

- 실행에 태그 달기: `HARNESS_TASK_ID=<task> HARNESS_RUN_ID=<run> claude ...`. SessionStart 훅이 env를 읽어 `runs`에 기록한다. 사후에 `record_event kind=run`으로 붙여도 된다.
- `compare_configs`: (task_id, config_hash)로 묶고 지표마다 n, 평균, 중앙값, 표본분산, 표준편차, 95% CI(t 분포, df > 30이면 z 근사)를 낸다.
- **워밍업 주의**: e2e에서 1회차 비용이 2·3회차의 7.4배였다. 전부 캐시 쓰기 때문이다. 이것 때문에 CI가 음수까지 벌어졌다. 비교할 때는 워밍업 1회를 버리거나 따로 보고하고, 평균보다 중앙값을 본다. 캐시 TTL(5m/1h)보다 실행 간격이 길면 다시 콜드 상태가 된다.
- 같은 설정의 config_hash는 cwd와 무관하게 같은 값이 나온다 (라벨 기반 매니페스트).
- 해시 대상: user/project/local settings.json, CLAUDE.md(user/project/.claude/local), `.claude/skills/**/SKILL.md`, `.claude/agents/*.md`, `.mcp.json`, `~/.claude/plugins/installed_plugins.json`.
- `~/.claude.json`은 휘발성 상태가 섞여 있어서 제외했다. 따라서 user 범위 MCP 서버 정의는 해시에 반영되지 않는다 (확인 필요: 분리할 방법).
