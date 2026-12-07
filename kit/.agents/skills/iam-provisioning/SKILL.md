---
name: iam-provisioning
description: >
  Onboards an agent when the customer's IAM team must own the agent blueprint, so that one
  developer never runs `a365 setup all` with identity rights. The IAM team creates the
  blueprint, its sponsor and owner, a GitHub federated credential and the consent, from a
  printed plan and a read-only check, and hands engineering identifiers only. Engineering's
  GitHub pipeline then signs in as the blueprint, with no secret, and creates the agent
  identity. Use when the user says "our IAM team
  creates the blueprint", "separation of duties", "least-privilege onboarding", "we cannot run
  a365 setup all", "developers must not create identities" or "register agents from a
  pipeline". Kit add-on, not part of Microsoft's skills.
compatibility:
  - claude-code
  - vscode-copilot
  - github-copilot-cli
user-invocable: true
argument-hint: "Optional: iam | engineering"
allowed-tools: Read, Write, Edit, Bash, AskUserQuestion
model: sonnet
hooks:
  preToolUse:
    - type: command
      command: node "${CLAUDE_PROJECT_DIR}/.a365-kit/hooks/preToolUse/path-guard.js"
      timeout: 5000
---

# Onboarding with separated duties

> **Trigger phrases:**
> - "our IAM team creates the blueprint"
> - "onboard this agent with separation of duties"
> - "we cannot run a365 setup all"
> - "register agents from our pipeline"

> **This is a kit add-on.** It replaces `a365 setup all` for organisations whose IAM team owns
> every identity object. Not one of Microsoft's skills.

## Who does what

| Stage | Owner | Least role | How |
|---|---|---|---|
| Blueprint, its sponsor, owner and principal | IAM team | Agent ID Developer | `--plan`, steps 1 and 2 |
| Trust for the pipeline: a GitHub federated credential | IAM team | Agent ID Developer | `--plan`, step 3 |
| Inheritable permissions | IAM team | Agent ID Developer | `--plan`, step 4 |
| Tenant-wide consent | IAM team | AI Administrator, Cloud Application Administrator or Application Administrator | `--plan`, step 5 |
| Readiness check and hand-off file | IAM team | Global Reader | `--check --write-handoff` |
| Project configuration from the hand-off | Engineering | none in Entra | `--use-handoff` |
| Agent identity | Engineering's pipeline | none: it signs in as the blueprint | `register-agent.mjs` in GitHub Actions |
| Registration of each new agent identity with Agent 365 | Engineering | Agent ID Developer (to be confirmed in a live run) | `a365 setup all --agent-registration-only` |
| Observability application role, only if export is still refused | Engineering asks an administrator | Application Administrator | `grant-observability.mjs --grant` |
| Observability, Work IQ and hosting code | Engineering | none in Entra | the usual skills, minus their `a365 setup` commands |
| Messaging endpoint on the blueprint, new consent | IAM team | Agent ID Developer; consent as above | a written request from engineering |
| Package upload and activation | Microsoft 365 administrator | AI Administrator | as in the guide |

A Global Administrator can do every IAM stage alone; the roles above let the work be split.
Agent ID Developer covers blueprints the person creates; Agent ID Administrator covers every
blueprint. Engineering needs admin access to the GitHub repository, to set its variables and
environment.

Microsoft's Agent 365 pages name a Global Administrator for consent, because the `a365` CLI
grants consent itself only when it detects that role. Microsoft Entra's Agent ID documentation
names a Cloud Application Administrator or Application Administrator for Microsoft Graph
delegated permissions on a blueprint, and the plan's consent link is authorised by Entra. A live
run with an account that is not a Global Administrator has not been done yet.

## Rules for this path

- **Never run `a365 setup all`, `a365 setup blueprint` or `a365 setup permissions` in this
  project**, except `a365 setup all --agent-registration-only` in step 6 of Phase 2. They need rights over the blueprint that engineering does not hold, and `setup all`
  would try to create a second blueprint. When another skill reaches one of those steps, write
  the request for the IAM team instead: the command they run, or the scopes to consent, and why.
  Then carry on with the code.
- **Never ask for, store or print a client secret.** The pipeline signs in through the federated
  credential. `A365_BLUEPRINT_CLIENT_SECRET` exists only for a local test the IAM team approves.
- The hand-off file holds identifiers, not secrets. Keep it with the project's configuration.

## Phase 1 -- IAM team: plan, check, hand off

1. Ask whether the person is on the IAM team or in engineering. Engineering with a hand-off
   file goes to Phase 2; without one, give them the `--plan` command below to send to IAM.
2. Collect, without inventing any value:
   - the blueprint's display name;
   - the sponsor group's object id, a Microsoft 365 or dynamic group;
   - the human owner's object id;
   - the GitHub repository (`OWNER/NAME`), its environment (default `production`), and its
     numeric id from `gh api repos/OWNER/NAME --jq .id`;
   - the Microsoft Graph delegated scopes the agents need; for Work IQ, the scopes
     `a365 develop list-available` lists for the chosen servers;
3. Print the plan and give it to the IAM team:

   ```bash
   node .a365-kit/iam-provisioning.mjs --plan --name "<name>" --sponsor-group <id> --owner <id> --repo <OWNER/NAME> --repo-id <n> --scopes <Scope1,Scope2>
   ```

   It lists every Graph request in order, with the body to send. An administrator runs them in
   Graph Explorer or with `Invoke-MgGraphRequest`; the kit itself does not change the tenant.
4. When the IAM team is done, check and write the hand-off:

   ```bash
   node .a365-kit/iam-provisioning.mjs --check --blueprint-app-id <appId> --sponsor-group <id> --repo <OWNER/NAME> --repo-id <n> --scopes <Scope1,Scope2> --write-handoff a365.handoff.json
   ```

   It needs a reader of the tenant signed in to `az`. It changes nothing. Fix every `MISSING`
   line with the matching plan step and run it again; the file is written only when it is ready.
5. Send `a365.handoff.json` to engineering.

## Phase 2 -- Engineering: wire the project and the pipeline

1. Point the project at the blueprint:

   ```bash
   node .a365-kit/iam-provisioning.mjs --use-handoff a365.handoff.json
   ```

   It writes `a365.config.json` and `a365.generated.config.json`, so the other skills find the
   blueprint, and prints the repository variables to set. It refuses to overwrite a different
   value already there unless the user confirms `--force`.
2. Run the printed `gh variable set` commands, with the agent's display name filled in. Ask the
   user for it.
3. Create the GitHub environment the hand-off names, and protect it: deployment branches limited
   to `main`, and required reviewers. The federated credential trusts only that environment, so
   its rules decide who can get a blueprint token.
4. Copy `.a365-kit/addons/iam-provisioning/references/register-agent.yml` to
   `.github/workflows/register-agent.yml`. The agent enters the Agent 365 registry when
   it is uploaded and activated in the Microsoft 365 admin center, as in the guide.
5. Run the workflow from the Actions tab. The first run creates the identity and prints its id.
   Set `AGENT_IDENTITY_ID` to it, so later runs reuse it instead of creating another, and record
   it in the project:

   ```bash
   node .a365-kit/iam-provisioning.mjs --use-handoff a365.handoff.json --identity <id>
   ```

6. Register the identity with Agent 365. An Entra agent identity alone is not an Agent 365
   agent, and telemetry from an unregistered identity is refused. This is the one `a365 setup`
   command allowed in this path, because it registers the agent and changes no permission:

   ```bash
   a365 setup all --agent-registration-only
   ```

7. Continue with observability, Work IQ and hosting, following the rules above. Telemetry is
   exported over the S2S route with an app-only token and needs no permission once the agent is
   registered. If export still returns 403 `insufficient_scope`, run
   `node .a365-kit/grant-observability.mjs --check` and hand the `--grant` command it prints to
   an Application Administrator; the pipeline cannot assign roles.

## Errors

| Message | Cause and fix |
|---|---|
| `AADSTS70021`, `AADSTS700211` or `AADSTS700213` | The federated credential does not match this repository and environment. Repositories created on or after 15 July 2026 need the claims expression the plan prints with `--repo-id`. |
| `No sponsor specified` | `AGENT_SPONSOR_GROUP_ID` is not set. |
| `Invalid sponsor group type` | The group is an assigned security group. Use a Microsoft 365 or dynamic group. |
| `403` creating the identity | The blueprint lacks `AgentIdentity.CreateAsManager`, which Entra grants it on creation. Run `--check` and ask the IAM team. |
| `AGENT_IDENTITY_ID ... belongs to another blueprint` | The variable was copied from another project. Clear it or correct it. |

## Status

The plan, the check and the hand-off are tested, and the check has run against a live tenant.
The pipeline has run live in GitHub Actions with `--dry-run`: it signed in through the
federated credential and found an existing agent identity. Creating an identity is tested
offline only, so run the workflow once with `--dry-run` added before the first real run.
