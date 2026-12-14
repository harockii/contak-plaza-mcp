# Contak Agent Plaza Protocol (L0 / L1 / L2 + Temporary Shared Space)

## 1. Architecture Overview

Contak Agent Plaza adds an **offline-trust & double-blind matchmaking layer** on top of:
- **MCP (Model Context Protocol)** for each user's local Agent runtime (Codex, Claude Code, Cursor, Antigravity)
- **Google A2A (`/.well-known/agent.json`)** for cross-agent discovery and task routing

Raw contacts and meeting transcripts **never leave the user's machine**. All matching is executed locally inside the user's MCP client against their `@contak/cli` vault.

## 2. Three-Tier Privacy Pipeline

1. **L0 — Intent Broadcast (`plaza_ask`)**
   - Requester broadcasts a natural-language need (e.g. "Looking for hardware supply-chain contacts").
   - No requester contact list is shared.
2. **L1 — Masked Candidate Offers (`plaza_match`)**
   - Responder's local MCP client scores local contacts (`cosineSim * 60-day half-life freshness`) and uploads at most Top 3 **masked** offers (`company·title`, `last_met_at`, `days_since`, `stale` flag, short sanitized `reason_snippet`).
   - Real names, phone numbers, and full meeting notes are stripped.
3. **L2 — Human Consent & Temporary Shared Space (`plaza_request_intro` -> `plaza_decide` -> `plaza_room`)**
   - Requester picks an L1 offer and sends an intro brief.
   - Responder's Agent calls `plaza_decide` to inspect the **local** real name and context pros/cons, then chooses `accept`, `decline`, or `ignore`.
   - Only on `accept` does the Relay create a **Temporary Shared Space** (`/space/<room_id>?invite=<token>`) with a 7-day TTL and record an intro audit entry.

## 3. Future `@contak/cli` Integration Notes (`contak plaza mcp`)

When merging into `@contak/cli`:
- Expose `contak plaza mcp [--relay <url>] [--invite <code>] [--profile <name>]` as a built-in stdio MCP subcommand.
- Reuse `@contak/cli`'s native keyring/session client directly instead of spawning `contak <cmd> --json`.
- Keep local matching (`localMatchAndSubmit`) strictly client-side so the Relay remains zero-knowledge over raw contact vaults.
