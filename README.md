# harness-meter

Claude Code 하네스 설정에 따라 비용과 토큰이 어떻게 달라지는지 측정하는 도구다. 구성은 MCP 서버, 훅 기록기, OTLP 수신기, 대시보드다.

1. [docs/DESIGN.md](docs/DESIGN.md): 저장 스키마, 지표 정의, 고정 오버헤드·귀속 규칙(A1–A6), 검증 계획과 현재 결과(V1–V6)
2. [docs/SCHEMA.md](docs/SCHEMA.md): 실측으로 확인한 transcript / 훅 / OTel 포맷
3. 코드: `src/` (db, ingest, hooks, hook-cli, otlp, analysis, http, server, cli), `public/index.html`
4. 테스트: `npm test` (실제 세션으로 만든 골든 픽스처 `test/fixtures`)
5. [docs/INSTALL.md](docs/INSTALL.md): 설치, 훅·OTel·MCP 설정, 실험 실행 방법

모든 비용은 **추정치**다 (단가 × transcript 토큰).

# 지표 리스트 추가
