# 원천 데이터 스키마 (실측 확인본)

이 문서의 필드명은 모두 **이 머신의 실제 파일/페이로드를 열어 확인한 것**이다. 확인 범위와 방법을 같이 적는다.
확인하지 못한 것은 `확인 필요`로 표시한다.

- 확인 환경: Claude Code 2.1.308 ~ 2.1.319, macOS, 2026-11-06
- 확인 방법: `~/.claude/projects` 최근 14일 jsonl 전수 스캔(레코드 타입·키 집계), 그리고 훅·OTLP 덤프용 `claude -p` 프로브 세션 1회 (haiku, 서브에이전트 1개 포함)
- 프로브 원본은 이메일·계정 ID만 지운 채 `test/fixtures/probe/`에 골든 픽스처로 남겼다.

## 1. 트랜스크립트 `~/.claude/projects/<cwd-slug>/<session_id>.jsonl`

한 줄에 JSON 레코드 하나. 1,266개 세션, 123,154줄을 백필했을 때 JSON 파싱 실패는 0건이었다.

### 1.1 레코드 타입 (최근 14일 관측)

| type | 측정에 쓰는 필드 | 비고 |
|---|---|---|
| `assistant` | `requestId`, `requestRef`, `message.model`, `message.usage`, `message.content[].type/name/id/input`, `timestamp`, `attribution*` | 콘텐츠 블록마다 레코드가 1개씩 생긴다 (§1.3) |
| `user` | `promptId`, `isMeta`, `message.content`, `toolUseResult.agentId`, `sourceToolUseID`, `isCompactSummary` | `promptId` = 턴 키 |
| `attachment` | `attachment.type`, `rendered[].content`, `renderedRole`, `timestamp` | `rendered`가 있으면 모델에 실제로 들어간 텍스트다 (§1.4) |
| `system` | `subtype`(`compact_boundary`, `turn_duration`, `stop_hook_summary`, …), `compactMetadata{trigger,preTokens,durationMs}` | |
| `api-request` | `id`, `querySource`, `shapeHash`, `params`, `cacheControl` | `assistant.requestRef` = `api-request.id` |
| `api-request-shape` | `shapeHash`, `shape{system[], tools[]}` | 요청에 실린 **system 프롬프트와 툴 정의 원문**. 일부 버전에만 있음: 백필 결과 호출의 58%에는 없었다 |
| `api-request-blob` | `hash`, `message` | 요청 메시지 블롭. 원본 그대로만 보존 (요청 재구성 규칙: 확인 필요) |
| `cost-state` | `totalCostUSD`, `modelUsage` | 원본만 보존 |
| 그 밖의 타입 | — | `last-prompt`, `mode`, `permission-mode`, `session-owner`, `atis-latch`, `ai-title`, `tools-used`, `custom-title`, `agent-name`, `queue-operation`, `frame-link`, `artifact-*`, `bridge-session`: 측정에 쓰지 않고 원본만 보존 |

백필 중에 새로 나온 타입(`agent-setting`, `fork-context-ref`)과 새 필드(`system.usageReport`, `assistant.apiError`, …)는 `unknown_fields` 테이블과 대시보드의 "Parser health"에 그대로 노출된다.

### 1.2 `message.usage` 필드 (assistant)

```
input_tokens                       number   캐시되지 않은 입력
output_tokens                      number
cache_creation_input_tokens        number   캐시 쓰기 합계
cache_read_input_tokens            number
cache_creation.ephemeral_5m_input_tokens   number   (TTL별 분할, 2.1.3xx 전 호출에 존재)
cache_creation.ephemeral_1h_input_tokens   number
output_tokens_details.thinking_tokens      number
server_tool_use{web_search_requests, web_fetch_requests}
service_tier, inference_geo, speed, fallback_credit, iterations[]
```
`iterations[]`는 3,593개 호출 모두 원소가 1개였고 합계가 상위 값과 같았다. 원소가 여러 개인 경우의 의미는 확인 필요다.

### 1.3 API 호출 단위 dedup

한 API 응답의 콘텐츠 블록(thinking/text/tool_use)마다 `assistant` 레코드가 따로 생긴다. 1,892개 requestId를 조사한 결과 **같은 requestId 안에서 usage가 다른 경우는 0건**이었다. 그래서 `requestId`를 API 호출 키로 쓰고, 첫 레코드의 usage를 채택한다.
`message.model == "<synthetic>"`(로컬 생성 메시지)는 제외한다.

### 1.4 하네스 주입물 (attachment)

`rendered`(배열, `[{content}]`)가 있는 attachment만 모델 컨텍스트에 들어간다. 타입별 관측 결과:

| 들어감 (rendered 있음) | 하네스 요소 kind |
|---|---|
| `skill_listing` | skill_listing |
| `deferred_tools_delta` | deferred_tool_listing |
| `mcp_instructions_delta` | mcp_instructions |
| `agent_listing_delta` | agent_listing |
| `instructions` (`files[].path` = CLAUDE.md 경로) | claude_md |
| `hook_additional_context`, rendered가 있는 `hook_success` | hook_context |
| `invoked_skills` (compaction 뒤 재주입) | skill_body |
| `date`, `environment`, `model`, `session_context`, `total_tokens_reminder`, `auto_mode`, … | harness_misc |
| `file`, `edited_text_file`, `opened_file_in_ide`, `selected_lines_in_ide`, `queued_command`, `compact_file_reference`, … | 대화 내용으로 분류 (하네스 아님) |

`hook_system_message`, `prompt_snapshot`, `deferred_tools_record`, `async_hook_response`, `credential_org`는 rendered가 없어서 컨텍스트에 들어가지 않는다.

**스킬 본문**: `Skill` tool_use가 나온 뒤 `user` 레코드(`isMeta:true`, `sourceToolUseID`=그 tool_use id)에 SKILL.md 본문이 담긴다.

### 1.5 턴 / 서브에이전트 / compaction

- **턴** = `user.promptId`. 같은 값이 훅 `prompt_id`, OTel `prompt.id`에도 그대로 있다. meta 레코드(시스템 알림, task-notification)도 자체 promptId를 가지므로 턴 테이블에 `is_meta`로 남긴다.
- **서브에이전트**: `<session_id>/subagents/agent-<agentId>.jsonl`과 `agent-<agentId>.meta.json`(`toolUseId`, `agentType`). 부모 턴은 `meta.toolUseId` → 부모 transcript의 Agent tool_use → 그때의 promptId로 찾는다. 보조로 부모 `user.toolUseResult.agentId`도 쓴다. 백필에서 부모를 찾지 못한 서브에이전트 호출이 26건(0.24%) 있었다 (unassigned로 노출).
- **compaction**: `system.subtype=="compact_boundary"`. 이 레코드는 `parentUuid:null`, `logicalParentUuid`, `compactMetadata{trigger: manual|auto, preTokens}`를 가진다.
  **주의: compaction 요약을 만드는 API 호출 자체는 transcript에 usage 레코드로 남지 않는다.** (실제 manual /compact 세션: preTokens 115,870, 대응하는 assistant 레코드 없음.) transcript만으로는 compaction 비용이 빠진다. OTel `api_request`에는 잡힐 것으로 예상하지만 확인 필요다 (프로브에서 compaction이 일어나지 않았다).

## 2. 훅 stdin 페이로드 (프로브에서 실측, Claude Code 2.1.319)

| 이벤트 | 키 |
|---|---|
| SessionStart | `session_id, transcript_path, cwd, hook_event_name, source` |
| UserPromptSubmit | `+ prompt_id, permission_mode, prompt` |
| PreToolUse | `+ prompt_id, permission_mode, effort, tool_name, tool_input, tool_use_id, agent_id, agent_type` |
| PostToolUse | PreToolUse 키 `+ tool_response, duration_ms` |
| SubagentStop | `prompt_id, permission_mode, agent_id, agent_type, effort, stop_hook_active, agent_transcript_path, background_tasks, session_crons` |
| Stop | `prompt_id, permission_mode, effort, stop_hook_active, last_assistant_message, background_tasks, session_crons` |
| SessionEnd | `prompt_id, reason` |
| PreCompact | **확인 필요** (프로브에서 발생하지 않음). 공식 문서 기준 `trigger`, `custom_instructions` |

- 스킬 실행: `PreToolUse.tool_name=="Skill"`, `tool_input.skill`
- 에이전트 실행: `tool_name=="Agent"`(`tool_input.subagent_type`), 그리고 `SubagentStop.agent_type`
- MCP 툴: `tool_name`이 `mcp__<server>__<tool>`
- 훅 실행: 이벤트 스트림에 행이 있다는 것 자체가 그 이벤트의 훅이 발화했다는 기록이다. 같은 이벤트에 걸린 다른 훅의 구성은 config 스냅샷(settings.json `hooks`)으로 알 수 있다.
- 훅은 실행한 `claude` 프로세스의 환경변수를 상속한다 (`HARNESS_TASK_ID` 전달을 e2e에서 확인).

## 3. OpenTelemetry (OTLP/HTTP JSON, 프로브에서 실측)

`CLAUDE_CODE_ENABLE_TELEMETRY=1 OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp OTEL_EXPORTER_OTLP_PROTOCOL=http/json OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`

- `POST /v1/metrics`: `claude_code.token.usage`(sum, `aggregationTemporality=1` = **DELTA**, monotonic; attr `type` ∈ input/output/cacheRead/cacheCreation, `model`, `query_source`(main|subagent), `agent.name`, `session.id`, `effort`)와 `claude_code.cost.usage`(같은 속성 체계). 값은 `asDouble`.
- `POST /v1/logs`: `body.stringValue == "claude_code.api_request"`이고 속성 `event.name=api_request`를 가진다. 속성은 `request_id`(= transcript `requestId`), `prompt.id`, `session.id`, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `cache_creation_5m_tokens`, `cache_creation_1h_tokens`, `cost_usd`, `duration_ms`, `ttft_ms`, `query_source`, `event.timestamp`.
  이 이벤트 덕분에 **API 호출 단위**로 교차 검증할 수 있다.
- 리소스 속성에 `user.email`, `organization.id`, `anthropic.plan`이 들어온다. 이 머신은 `plan=team`(구독)이었고, 이것이 V4(Console 대조)의 적용 범위에 영향을 준다 (DESIGN.md §5).
- protobuf 인코딩은 받지 않는다 (`http/json` 필수).
