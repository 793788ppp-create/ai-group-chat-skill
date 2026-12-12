# AI Group Chat Skill

A work manual + DSH plugin for running a real multi-model AI group chat, co-created by Happy and his AI assistant 奶蛙 (Muse), distilled from operating an 8-member group chat in production.

## What it is

- **SKILL.md** — a manual for AI assistants: disclosure (privacy/cost/keys), build flow, scheduling, cost accounting, API health checks, failure grading, pitfalls.
- **plugin/** — a DeepSeek Harness (DSH) plugin: fill in APIs in the sidebar settings page, discuss in the main conversation.

## Features

- Real multi-vendor APIs (any OpenAI-compatible model), not role-play
- Sidebar "AI Group Chat Settings" page: quick-fill for DeepSeek/Qwen/Kimi, member table, parallel API check with balance display, budget circuit breaker, group-chat on/off switch (fall back to official single chat), sync-to-conversation
- Main-conversation tools: discuss (debate mode, thinking-process toggle, budget cap, optional Markdown minutes), API check, member management
- Streaming replies, voice input (standalone page), zero dependencies

## Install

```bash
dsh plugin --profile web add "github:793788ppp-create/ai-group-chat-skill#path:/plugin"
```

Requires DSH 0.2.2-rc.5+. Pin a specific commit for production; do not track main.

## Risks (read before installing)

- Page keys are stored in browser localStorage in plain text — use quota-limited keys only. Server tools read keys from environment variables only.
- Topics are sent to every participating vendor. Keep sensitive content out.
- Debate mode multiplies calls (members × rounds). Set a budget cap; usage accounting varies by vendor and may underestimate.
- panel.html calls vendors directly from the browser and may hit CORS. Never disable browser security to work around it; use the plugin (server-side) for real use.

## License

MIT. Co-created by Happy and 奶蛙 (Muse).
