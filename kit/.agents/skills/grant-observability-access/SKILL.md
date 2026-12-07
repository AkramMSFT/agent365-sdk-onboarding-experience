---
name: grant-observability-access
description: >
  Fallback for Agent 365 telemetry that is refused with 403 insufficient_scope after the agent is
  registered. Checks and grants the application role Agent365.Observability.OtelWrite (on the
  Observability API, which some tenants show as "maven-prod") on the blueprint, and, only when
  asked, on an agent identity that is not registered or the delegated consent for an agent that
  still exports on the delegated route. A registered agent exporting over the S2S route needs
  none of this. Read-only check first; the grant needs an administrator signed in to az, who
  confirms it. Use when span export returns 403 after `a365 setup all --agent-registration-only`,
  or when the user says "grant observability access", "fix the maven permission" or "the agent's
  telemetry is not authorised". Kit add-on, not part of Microsoft's skills.
compatibility:
  - claude-code
  - vscode-copilot
  - github-copilot-cli
user-invocable: true
argument-hint: "Optional: blueprint | identity | blueprint,identity"
allowed-tools: Read, Bash, AskUserQuestion
model: sonnet
hooks:
  preToolUse:
    - type: command
      command: node "${CLAUDE_PROJECT_DIR}/.a365-kit/hooks/preToolUse/path-guard.js"
      timeout: 5000
---

# Grant the Agent 365 observability permission

> **Trigger phrases:**
> - "grant observability access to this agent"
> - "fix the maven-prod permission"
> - "telemetry export returns 403 insufficient_scope"

> **This is a kit add-on, and a fallback.** Agent 365 telemetry is exported over the S2S route
> with a token issued to the agent itself. A registered blueprint agent or AI Teammate needs no
> `Agent365.Observability.OtelWrite` permission, and a365 CLI 2.0 no longer asks for it. Not one
> of Microsoft's skills.

## Before granting anything

1. Run `node .a365-kit/status.mjs` to see the registration and telemetry route. A `maven-prod`
   consent message from an older `a365` CLI is not a blocker. If that message is
   the only reason the user is here, say so and stop.
2. If span export returns 403, make sure the agent is registered first:

   ```bash
   a365 setup all --agent-registration-only
   ```

   Restart the agent and send one message. Continue below only if export still returns 403
   `insufficient_scope`.

## What it grants, and to whom

| Grant | When | Principal |
|---|---|---|
| Application role `Agent365.Observability.OtelWrite` | export still refused after registration, Microsoft's documented fallback | the blueprint (default) |
| Application role `Agent365.Observability.OtelWrite` | an agent identity that is not registered with Agent 365, such as one an IAM pipeline created | the agent identity (`--principals identity`) |
| Delegated consent for `Agent365.Observability.OtelWrite`, tenant-wide | an existing agent that still exports on the delegated route (`--delegated`) | the blueprint; agent identities inherit it |

Never add the delegated consent to a new agent: move it to the S2S route with the
`instrument-observability` skill instead.

An Entra access package can deliver the same role with approvals and expiry. That is a
governance choice, not a requirement. `.a365-kit/shared/observability-access-package.md` covers it.

## Phase 1 -- Check (read-only)

1. Confirm `a365.generated.config.json` exists in the project root. Without it, stop: run
   `a365-setup` first.
2. Choose the principals: `blueprint` by default. Add `identity` only for an unregistered agent
   identity, and `--delegated` only for an agent that still exports on the delegated route. Say
   which you chose and why.
3. Run the check. It only reads from Microsoft Graph:

   ```bash
   node .a365-kit/grant-observability.mjs --check --principals <choice>
   ```

   It uses the account `az` is signed in with. Exit 0 means everything is in place: stop here
   and tell the user. Exit 3 lists what is missing. Exit 2 is a sign-in or configuration problem;
   show the message, which names the fix.

## Phase 2 -- Grant (administrator)

The grant writes to the tenant, so an administrator signs in and confirms it, as with blueprint
and Agent ID creation. Tell the user, verbatim, filling in the options:

> An administrator runs this in a terminal in this folder. The application role needs an
> Application Administrator or Global Administrator; the delegated consent, when asked for,
> needs an AI Administrator, Cloud Application Administrator, Application Administrator or Global
> Administrator.
>
> ```
> az login --tenant <tenantId from a365.config.json>
> node .a365-kit/grant-observability.mjs --grant --principals <choice>
> ```
>
> It shows what it will grant and asks before changing anything. If the account lacks a role,
> it prints a PowerShell alternative to hand to someone who has it.

If the signed-in user is that administrator and says so, you may run the command yourself with
`--yes` after they approve in chat. Never pass `--yes` without that approval.

Do not use `a365 setup all` again to fix only this permission: it can issue a new client secret.

## Phase 3 -- Verify

1. Run the Phase 1 check again. Every line must read `granted`.
2. Restart the agent, so it requests a new token that carries the role, and send one message.
   The exporter should log a 2xx for the span batch. Activity can take several minutes to appear.

## Summary to show the user

```
Observability API     <display name> (<object id>)
Application role      granted | missing        blueprint <object id>
Application role      granted | missing | n/a  agent identity <object id>
Delegated consent     granted | missing | n/a  blueprint <appId>
Next                  restart the agent and send a test message
```
