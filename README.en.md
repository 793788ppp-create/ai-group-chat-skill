# AI Group Chat Skill

A work manual + DSH plugin for running a real multi-model AI group chat, co-created by Happy and his AI assistant 奶蛙 (Muse), distilled from operating an 8-member group chat in production.

## What it is

- **SKILL.md** — the core manual for AI assistants: non-negotiable rules, intent trigger table, hosting norms, discussion modes, cost essentials. Details live in `references/`.
- **references/** — nine chapters: hosting, discussion modes, scheduling, cost control, context, privacy/keys, troubleshooting, self-hosted deployment, provider adaptation.
- **evals/** — behavior evaluation set (scenarios + expected behavior + manual steps; plugin behavior via mock tests, zero real requests), plus an offline doc-consistency check (`node evals/check-docs.mjs`).
- **core/** — platform-agnostic engine (scheduling, cost/budget, context caps, stop, member management); storage/fetch/keys are injected by the shell. No DSH dependency.
- **shells/pwa/** — phone PWA shell: designed to be installable to the home screen and run full-screen (on-device install, offline cold start, version upgrade, and real vendor CORS are not yet verified — not claimed as passing), keys stored only on-device. See `shells/pwa/README.md` for deployment and CORS notes.
- **shells/standalone/** — standalone CLI shell proving the core runs without DSH.
- **plugin/** — a DeepSeek Harness (DSH) plugin shell (thin adapter over core): fill in APIs in the sidebar settings page, discuss in the main conversation.

## Features (v0.5.5, free open-source candidate; bring your own key)

- Real multi-vendor APIs (any OpenAI-compatible model), not role-play; simulated discussion means zero real API calls and is always labelled as simulated
- Five server tools: `ai_group_chat` (discuss), `ai_group_chat_check` (API health check), `ai_group_chat_members` (member management incl. enable/disable), `ai_group_chat_stop` (stop: no new calls, spoken part returned and marked stopped), `ai_group_chat_usage` (monthly usage and pending reconciliation of unconfirmed requests: list per-record, charge actual tokens or release, idempotent)
- Seven discussion modes: independent / roundtable / debate / review are native to the plugin; expert consultation, anonymous review, and consensus decision are orchestrated by the host via targeted `only` calls. Recommended default: independent answers + cross-review + host summary
- Precise participant control: `only` order is speaking order; empty `only` errors with zero calls; unknown or disabled members error by name (never silently substituted); omitting `only` means all enabled members, with the actual roster and cost estimate returned
- Cost honesty: debates grow super-linearly (8 members × 3 rounds ≈ 240k tokens total at an 800-token reply cap, per the documented formula the plugin also uses); debate mode at any size, more than 3 participants, more than 9 calls, or an estimate over 20,000 tokens requires an estimate and user confirmation before starting (enforced in the core)
- Monthly budget circuit breaker (reservation-based): usage is bucketed by month in `~/.dsh/ai-group-chat-usage.json`; before sending, settled + reserved + pending-unconfirmed + estimate must fit the cap or the call is rejected (cap 0 = unlimited). Character-based estimation cannot guarantee the vendor's actual usage stays under the cap (e.g. reserved 812, vendor reports 950, cap 900 — the ledger settles at 950); it is a pre-send gate plus honest settlement, not an absolute hard cap. Unconfirmed requests (sent, no response, fee unknown) hold quota across sessions until charged/released per record. A corrupted ledger pauses capped calls instead of resetting to zero; separate devices keep separate ledgers
- Member enable/disable (`enabled`) is server-side state; the settings page switch is a browser-local draft with no server sync (page disable ≠ server disable); disabled members are skipped in both speaking and checks
- Context cap for debate/roundtable (topic + recent full messages + truncation notice); original records remain available for verification
- Sidebar "AI Group Chat Settings" page: quick-fill for DeepSeek/Qwen/Kimi, member table, parallel API check with balance display (a passing check means "endpoint reachable / model exists" — only a real reply counts as connected)
- Streaming replies, voice input (standalone page), zero dependencies

## Install

Since v0.5.0 the plugin is a thin adapter over `core/`; installing the `plugin/` subdir alone misses the core. Bundle first (`npm run bundle` → `dist/dsh-ai-group-chat/` with a core copy, plus `dist/pwa/`), then install the bundled directory. The command below applies to v0.4.0 and earlier:

```bash
dsh plugin --profile web add "github:793788ppp-create/ai-group-chat-skill#path:/plugin"
```

Requires DSH 0.2.2-rc.5+. Pin a specific commit for production; do not track main. See `plugin/README.md` for the current on-device verification status of v0.4.0/v0.5.1 behavior. v0.5.5 is released as a free open-source candidate (bring your own key; 0.5.2–0.5.5 accumulated into this release; 117/117 mock/static tests, independent re-review 13/15 passed with zero reproduced code defects; on-device/CORS/multi-platform evidence still insufficient) (fixes from an independent re-review of v0.5.4: PWA reservations read the latest saved monthly cap inside the ledger lock and merge the stricter limit, so stale tabs, mid-discussion cap lowering, and imported settings apply to the next request; invalid/unreadable settings pause instead of silently meaning unlimited; settings save rejects empty/negative/non-numeric caps and keeps the previous value, only an explicit 0 removes the cap; key-storage wording unified). v0.5.4 shipped together with v0.5.5 (fixes from an independent re-review of v0.5.3: cross-session quota hold for unconfirmed requests with per-record idempotent charge/release reconciliation in PWA/plugin/CLI, member-version recheck at the final send step, boolean-only confirmation, shared preview/execution plan, real-private-IP-only plain-HTTP allowance, honest soft/hard budget boundary; all mock/static tests, on-device PWA/CORS and multi-platform still unverified). v0.5.3 shipped together with v0.5.5 (fixes from an independent re-review of v0.5.2: unified messages-based input estimation, numeric-string monthly cap normalization, post-reservation authorization recheck, unknown-fee pending accounting, unified adapter return contract, legacy sync adapter compatibility). v0.5.2 shipped together with v0.5.5 (fixes from an independent re-review of v0.5.1: atomic shared-ledger budget reservation/settlement, corrupted-ledger pause instead of empty-ledger fallback, explicit null member list rejection, debate confirmation at any size, stop/authorization checks before every retry, import validation with rollback, scoped service-worker caches); PWA on-device install/offline/CORS are not yet verified on a real phone.

## Risks (read before installing)

- Page keys are stored in browser localStorage in plain text — use quota-limited keys only. Server tools read keys from environment variables only. Exports exclude keys by default; the only exception is an explicitly opted-in, double-confirmed plaintext backup in the PWA.
- Topics are sent to every participating vendor. Sensitive material (unpublished papers, personal data) requires explicit user confirmation before sending.
- Debate mode multiplies calls (members × rounds) with super-linear input growth. Set a monthly token cap; cap 0 means the breaker never triggers.
- panel.html is a standalone static page kept in the repo only: it is not shipped in the plugin package and DSH does not serve it (404 inside DSH); download it from the repo and open it locally. It is detection-only (connectivity/model existence; the direct-chat entry has been removed because it had no confirmation gate, budget, or roster rules) and may hit CORS. Never disable browser security to work around it; use the plugin tools or the PWA for real discussions.
- Platform coverage, honestly: this package contains no APK/EXE build and no dev on-device record; the Node CLI and PWA modules have mock/static/simulated tests, while DSH host loading, phone installation/offline behavior, and per-vendor CORS remain to be verified on real devices.

## License

MIT. Co-created by Happy and 奶蛙 (Muse).
