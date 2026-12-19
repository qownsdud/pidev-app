# pidev

**Ultra-Low-Quota Antigravity In-App Desktop Console** (`AutoMix Hydrogen→Neon Cascade` + `LongCodeZip Target Slicing` + `CoD/TALE Output Budget` + `AST Signature Pruning` + `Observation Masking` + `Warm Prefix Cache` + `3-Stage Cascade Patch` + `Serena LSP` + `RTK`).

`pidev` delivers a pure, self-contained desktop coding workspace powered by your official Google AI Pro / Ultra **Antigravity (`agy`)** runtime — **never opening external web browsers** — while reducing per-task quota consumption dramatically through deterministic local routing, context slicing, and verification.

---

## Core Architecture (Structural Quota-Saving Engines)

1. **`RouteLLM` / `AutoMix` Deterministic Model Cascade (`Auto`: `Hydrogen → Neon`)**
   - Default `Auto` mode scores prompt & target complexity locally at 0 tokens: routine coding edits start on `Gemini 4 Hydrogen` (`1.0x` cost), while complex multi-file architectural tasks route directly to `Gemini 4 Neon` (`2.0x`).
   - If `Hydrogen` produces a patch that fails the 0-quota local `VerifyGate` (`Serena LSP` + test/typecheck), `pidev` automatically escalates to `Gemini 4 Neon` with the compressed `RTK` failure delta.
   - In `Agent` mode, `Auto` routes to Google's official `gemini-pro-orchestrator-neon` hybrid planner/executor.

2. **`LongCodeZip` / `SWE-Pruner` Large Target File Function Slicing**
   - Keeps normal files (<240 lines) intact to preserve 100% prefix cache stability, while slicing large target files (400–6,000+ lines) into a compact top-level symbol map plus only the goal-relevant function/class blocks (~60%–95% input reduction).
   - Supports on-demand line-range expansion via `[NEED_FILES: path/to/file.ts:L100-L220]` (`MAX_BOUNCES = 1`).

3. **`Chain of Draft` (`CoD`) + `TALE` Output & Thinking Budget Controller**
   - `Thinking: Auto` dynamically assigns `low` / `medium` / `high` reasoning effort by task complexity and constrains internal draft steps (`<=5 words/step`) and non-diff prose (`<=2–5 lines`), cutting 5x-weighted output & thinking tokens by ~70%.

4. **AST Neighbor Signature Pruning & $k$-Hop Dependency Graph (`RepoGraph` / `LocAgent`)**
   - Compresses 1-hop imported/referencing neighbor files (`Serena LSP` + static AST import graph) into typed structural signatures (~85%–94% smaller).

5. **Warm Persistent Stream & JetBrains Observation Masking (`arXiv:2508.21433`)**
   - Maintains a warm `agy --input-format stream-json --output-format stream-json` process per conversation so Turns 2..6 hit server-side `cache_read_tokens` (~80%–99% cache hit) and skip re-sending unchanged files.
   - Rotates automatically after 6 turns (or >75k active context tokens) using zero-LLM **Observation Masking**, replacing old diffs and code dumps with 1-line deterministic placeholders.

6. **0-Quota 3-Stage Cascade Patch Engine + `Serena LSP` / `RTK` Auto-Verify Gate**
   - Applies `[PIDEV-PATCH-V1]` unified diffs locally via `Romelium/mpatch` → zero-dependency `builtinFuzzyPatcher` (`CRLF`/`LF` preservation, relative indentation realignment, `...` wildcard anchors) → optional local Ollama `Osmosis-Apply-1.7B`, with byte-exact per-turn rollback checkpoints.
   - Minimal composer bar displays clean single-word controls (`Auto / Hydrogen / Neon / Carbon` · `Eco / Agent` · `Auto / Off / Low / Medium / High`), signed-in Google account email in the bottom-left sidebar, and live `Pro · 5h XX% · 7d YY%` quota status.

---

## Independent Code Audit Pipeline (Claude CLI + Gemini 분리 스트림 폴백)

- **역할:** 사람 + Gemini(`agy`)가 설계·구현, Claude(`claude` CLI)는 `git diff`만 보고 도면과 대조하는 **독립 감사관**.
- **`.pidev/` 2계층 도면:** `decisions.md`(전역 원칙) + `task.md`(현재 작업: 목표·체크리스트·합의 흐름·허용 파일·기각안). Git 저장소면 `.gitignore`는 건드리지 않고 `.git/info/exclude`에만 `.pidev/`를 등록합니다.
- **감사 입력은 4종으로 고정:** `decisions.md` · `task.md` · `git diff`(`.pidev/` 제외) · 0토큰 `localFacts`(구조 변화, 범위 이탈·빈 catch·타입 무시·테스트 스킵·신규 TODO 스캔, VerifyGate/RTK 요약). 채팅 기록은 전달하지 않습니다.
- **폴백:** `claude` 미설치·실패·한도 초과 시 구현 세션과 물리적으로 분리된 별도 `agy` 프로세스가 같은 감사 프롬프트를 수행합니다.
- **UI:** 컴포저 `[engine: Gemini | Claude] + [model · mode · think]`, 메시지 앞 `@claude` 직접 호출, 우측 `[도면] [감사 리포트] [Claude 대화]` 탭, 결재 바 `[최종 승인] [롤백] [비상: Claude 직접 수정]`(실행 전 체크포인트).
- **자동 감사:** 설정의 `구현 완료 후 자동 감사 실행`(기본 OFF).

---

## Parallel & Remote Runtime Architecture (`pidevd` · `Git Worktree` · `Session Bridge` · `Async Sync`)

- **`pidevd` (`pidev-app serve` / `pidevd`)**: 로컬·원격 겸용 RPC/스트림 데몬. LAN / Tailscale / SSH 페어링(`pidev-app pair <url> <token>`, `safeStorage` 암호화 보관)을 통해 노트북 UI가 원격 데스크톱 `pidevd`의 네이티브 리모컨으로 동작합니다.
- **탄력적 시야 확장**: 평시 0토큰 압축을 유지하되, 복합 작업 및 `VerifyGate` 실패 시 `[NEED_FILES]` 허용 횟수·예산 완화 및 0토큰 교차 심볼 원문 보강을 자동 적용합니다.
- **`Git Worktree` 병렬 격리 & `Split Panes` & 줄 단위 Diff 재지시**: 원본 `.pidev/decisions.md`는 공유하고 워크트리별 `task.md`·감사·체크포인트는 독립 격리하며, 채팅·원시 PTY·도면/결재·Git Diff 자유 분할 패널과 선택 Diff Hunk 기반 저토큰 코멘트 재지시를 제공합니다.
- **`Session Bridge` (`[핑퐁: OFF | ON]`) & 워커 분업**: 온라인(1.5s 헬스체크 통과) 열린 세션 간 대화 무합방 질의(기본 `핑퐁: OFF` 1회 고정, `ON` 시 `maxRounds`·`hopLimit=1`·즉시 중단 3중 브레이크 + 1줄 접이식 로그 카드)와 워크트리 워커 분업을 지원합니다.
- **`Async Sync Layer`**: 다중 PC 및 우분투·윈도우 듀얼부팅 환경을 위해 GitHub Secret Gist(`ETag` 304 조건부 조회) 및 로컬 공유 폴더 기반 `Write-Own, Read-All` 통계·도면 경량 동기화와 좌하단 쿼터 통합 팝오버를 제공합니다.

---

## Install / Update (Clean Atomic Upgrade)

```bash
curl -fsSL https://raw.githubusercontent.com/qownsdud/pidev-app/main/release/pidev-install-linux.sh -o /tmp/pidev-install-linux.sh
bash /tmp/pidev-install-linux.sh
```

- **Ubuntu / Linux (local repo):** `./release/pidev-install-linux.sh` (or `./install.sh`)
- **Windows:** `release/pidev-install-windows.ps1` (or `Install-pidev.bat`)
- **Uninstall Desktop Entry (Linux):** `./uninstall-desktop.sh`

---

## Development & Packaging Commands

```bash
npm install              # Install dependencies (Node >= 24.15.0)
npm run typecheck        # Strict TypeScript check (tsc --noEmit)
npm test                 # Run automated unit & E2E tests
npm run build            # Bundle Electron main/preload/CLI + PTY viewer client
npm run desktop          # Launch pidev Desktop app in dev mode
npm run doctor           # Run CLI toolchain & Antigravity quota diagnostics
npm run build:linux      # Build Linux unpacked dir, AppImage, and .deb
npm run build:installer  # Regenerate release/ single-file installers
```
