# AI Group Chat Skill

A work manual + DSH plugin for running a real multi-model AI group chat, co-created by Happy and his AI assistant 奶蛙 (Muse), distilled from operating an 8-member group chat in production.

## What it is

- **SKILL.md** — the core manual for AI assistants: non-negotiable rules, intent trigger table, hosting norms, discussion modes, cost essentials. Details live in `references/`.
- **references/** — nine chapters: hosting, discussion modes, scheduling, cost control, context, privacy/keys, troubleshooting, self-hosted deployment, provider adaptation.
- **evals/** — behavior evaluation set (scenarios + expected behavior + manual steps; plugin behavior via mock tests, zero real requests), plus an offline doc-consistency check (`node evals/check-docs.mjs`).
- **core/** — platform-agnostic engine (scheduling, cost/budget, context caps, stop, member management); storage/fetch/keys are injected by the shell. No DSH dependency.
- **shells/pwa/** — phone PWA shell: installable to the home screen, full-screen, keys stored only on-device. See `shells/pwa/README.md` for deployment and CORS notes.
- **shells/standalone/** — standalone CLI shell proving the core runs without DSH.
- **plugin/** — a DeepSeek Harness (DSH) plugin shell (thin adapter over core): fill in APIs in the sidebar settings page, discuss in the main conversation.

## Features (v0.5.1)

- Real multi-vendor APIs (any OpenAI-compatible model), not role-play; simulated discussion means zero real API calls and is always labelled as simulated
- Four server tools: `ai_group_chat` (discuss), `ai_group_chat_check` (API health check), `ai_group_chat_members` (member management incl. enable/disable), `ai_group_chat_stop` (stop: no new calls, spoken part returned and marked stopped)
- Seven discussion modes: independent / roundtable / debate / review are native to the plugin; expert consultation, anonymous review, and consensus decision are orchestrated by the host via targeted `only` calls. Recommended default: independent answers + cross-review + host summary
- Precise participant control: `only` order is speaking order; empty `only` errors with zero calls; unknown or disabled members error by name (never silently substituted); omitting `only` means all enabled members, with the actual roster and cost estimate returned
- Cost honesty: debates grow super-linearly (8 members × 3 rounds ≈ 240k tokens total at an 800-token reply cap, per the documented formula the plugin also uses); more than 3 participants requires an estimate and user confirmation before starting
- Monthly budget circuit breaker, actually enforced: usage is bucketed by month in `~/.dsh/ai-group-chat-usage.json`; exceeding the monthly token cap rejects new calls (cap 0 = unlimited)
- Member enable/disable (`enabled`) is server-side state, aligned with the settings page switch; disabled members are skipped in both speaking and checks
- Context cap for debate/roundtable (topic + recent full messages + truncation notice); original records remain available for verification
- Sidebar "AI Group Chat Settings" page: quick-fill for DeepSeek/Qwen/Kimi, member table, parallel API check with balance display (a passing check means "endpoint reachable / model exists" — only a real reply counts as connected)
- Streaming replies, voice input (standalone page), zero dependencies

## Install

Since v0.5.0 the plugin is a thin adapter over `core/`; installing the `plugin/` subdir alone misses the core. Bundle first (`npm run bundle` → `dist/dsh-ai-group-chat/` with a core copy, plus `dist/pwa/`), then install the bundled directory. The command below applies to v0.4.0 and earlier:

```bash
dsh plugin --profile web add "github:793788ppp-create/ai-group-chat-skill#path:/plugin"
```

Requires DSH 0.2.2-rc.5+. Pin a specific commit for production; do not track main. See `plugin/README.md` for the current on-device verification status of v0.4.0/v0.5.1 behavior. v0.5.1 is unpublished (security/billing fixes from an external review: key-to-endpoint binding in the PWA, core-enforced confirmation gate for >3 members, monthly budget cannot be loosened per-call, usage normalization, stop during rate-limit backoff); PWA on-device install/offline/CORS are not yet verified on a real phone.

## Risks (read before installing)

- Page keys are stored in browser localStorage in plain text — use quota-limited keys only. Server tools read keys from environment variables only.
- Topics are sent to every participating vendor. Sensitive material (unpublished papers, personal data) requires explicit user confirmation before sending.
- Debate mode multiplies calls (members × rounds) with super-linear input growth. Set a monthly token cap; cap 0 means the breaker never triggers.
- panel.html is a standalone static page kept in the repo only: it is not shipped in the plugin package and DSH does not serve it (404 inside DSH); download it from the repo and open it locally. It calls vendors directly from the browser and may hit CORS. Never disable browser security to work around it; use the plugin (server-side) for real use.

## License

MIT. Co-created by Happy and 奶蛙 (Muse).
