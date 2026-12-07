# Step by step: what to say, and when to leave your CLI

Every step of onboarding is started by typing one phrase to your coding CLI: Claude Code, GitHub Copilot CLI, Cursor, or any other that reads the kit. This page is the sequence: the phrase, what happens, and the handful of moments where you run one command in your own terminal because the CLI's shell cannot.

Three stages, each optional after the first. Stop at whichever finish line you need.

| Stage | Outcome | You say |
|---|---|---|
| **1. Register** | Blueprint, Entra identity, permissions, telemetry code. The agent is in the Agent 365 registry and visible to security. | *Onboard this agent to Agent 365.* |
| **2. Chat** | Users can talk to it in Teams and Microsoft 365 Copilot. | *Make this agent chattable in Teams.* |
| **3. Govern** | Sensitive prompts blocked by Purview DLP before the model; Insider Risk sees the agent. | *Add Purview DLP to my agent.* |

The phrases work verbatim in every supported CLI. Type them exactly; the skills match on them.

---

## Before you start (once)

1. Extract the kit into your agent project's root folder.
2. Open a **normal** terminal there (not Administrator on Windows) and run the launcher. It checks every prerequisite and prints install commands for anything missing:
   ```
   .\agent365-kit.ps1          # Windows
   ./agent365-kit.sh           # macOS / Linux
   ```
3. Sign in: `az login --allow-no-subscriptions`.
4. Check the tenant: `a365 setup requirements`. It needs no role. If it reports no CLI client app in the tenant, an Application Administrator sets one up.
5. Start your CLI in the project folder. Confirm it sees the skills. In Copilot, run `copilot skill list`; in Claude Code, ask *What Agent 365 skills do you have?* Expect sixteen: eight Microsoft skills and eight kit add-ons.

---

Registering an agent, its telemetry and publishing it need no Global Administrator. Each stage below names the least roles it needs; the [guide](../GUIDE.md#roles-who-can-do-each-step) has them all in one table.

## Stage 1: Register

**Minimum role:** Agent ID Administrator, because setup adds a client secret to the blueprint. An AI Administrator, Cloud Application Administrator or Application Administrator then opens the consent link setup prints, and S2S grants need an Application Administrator. As a Global Administrator, setup does it all in one run.

**Say:** *Onboard this agent to Agent 365.*

The `a365-setup` skill detects your language and framework, then asks three things. Answer in the chat:

| It asks | Choose |
|---|---|
| Confirm what it detected | `yes`, or correct it |
| Capabilities (1 Register · 2 Observability · 3 WorkIQ · 4 AI Teammate) | `1, 2` for a first run; add `3` for M365 data access; `4` only if the agent should have its own mailbox and UPN |
| Auth mode (not asked for AI Teammate) | **OBO**. The CLI created the delegated grants itself on our tenants; yours may still require an administrator to consent, and setup says so if it does |

> **What this choice decides, and what it doesn't.** Pick 1–3 (OBO or S2S) and the agent's identity is created during `a365 setup all`; it is registered and governable with nothing to upload. Pick 4 (AI Teammate) and the identity is minted later, when the admin creates the instance. **Either way, appearing in Teams and Copilot requires the app package** (`manifest.zip`) uploaded and activated in the admin centre. Stage 2 covers it for both paths. The only difference is the command: on the blueprint path plain `a365 publish` refuses ("nothing to publish for blueprint-based agents"), and `a365 publish --aiteammate true` builds the package without changing your agent's kind.

It writes config and code, then reaches `a365 setup all`. **This is the first "leave your CLI" moment:**

1. Copy the exact command from the approval prompt.
2. Decline it in the CLI.
3. Paste it into a second normal terminal in the same folder. Answer its prompts and complete the sign-in pop-up.
4. Back in the CLI, say: *`a365 setup all` completed in a separate terminal. Read `a365.generated.config.json` and continue.*

Telemetry needs no extra permission: a registered agent exports over the S2S route with a token issued to itself. If an older CLI prints a `maven-prod` consent message, it is not a blocker. If span export later returns 403, run `a365 setup all --agent-registration-only`; only if it still returns 403, say *Grant observability access to this agent.*

Optionally, in step 3, prefix the command with `node .a365-kit/run-a365.mjs` (for example `node .a365-kit/run-a365.mjs setup all …`). It runs the same CLI and sign-in and keeps its exit code.

It finishes the code (observability, and WorkIQ if chosen) and stops. Two checks before you call Stage 1 done:

- **Install the packages** (the skill lists them but does not install): `pip install -r requirements.txt` / `npm install` / `dotnet restore`, then confirm your agent still imports or builds. Python with WorkIQ: if the import fails on `microsoft_agents_a365.runtime`, add `microsoft-agents-a365-runtime>=1.0.0` and install again.
- **Say:** *Validate A365 code.* If it reports observability incomplete, **say:** *Add observability to this agent.* and validate again.

**Finish line: Registered.** Your agent exists in the registry with an identity. Many teams stop here.

---

## Stage 2: Chat in Teams and Copilot

Which phrase depends on the kind you chose in Stage 1.

### Blueprint-based agent (you chose Register / Observability / WorkIQ)

**Minimum role:** Agent ID Developer for the endpoint, a Global Administrator for `a365 setup permissions bot`, and an AI Administrator to upload and activate.

**Say:** *Make this agent chattable in Teams.*

The `add-messaging-endpoint` add-on adds the `/api/messages` host for your language, proves it (health 200, anonymous POST 401), asks whether to start a dev tunnel or use a URL you host, and registers the endpoint on the blueprint, all from the CLI's shell. It then stops at the **second "leave your CLI" moment**, in the same folder:

```
a365 setup permissions bot        # answer y when it asks about the application permission
```

Then verify in the Teams Developer Portal (it gives you the link) that **Agent Type = API Based** and **Notification URL** matches. Tell the CLI you are done.

**Then package and upload. The agent is not visible in Teams until this is done.** Plain `a365 publish` refuses on this path; use the flag (it does not change your agent's kind):

```
a365 publish --aiteammate true       # writes manifest/manifest.zip; your own terminal. Verified on CLI 1.1.221; check --help on a newer CLI
```

Edit `manifest/manifest.json` first if you want a better `name.short` (30 chars max), description or icons, then re-run. An admin uploads `manifest/manifest.zip` at **Microsoft 365 admin center → Agents → All agents → Upload custom agent**, activates it for an audience, and creates the instance if offered. Allow a few minutes.

**Test:** *Test this agent without Teams.* adds the loopback dev channel (`test-local-channel`). AgentsPlayground cannot sign in to a blueprint host, so Microsoft's *Test this agent locally* returns 401 here. In Teams, search for the agent by name and say hello (after the upload).

### AI Teammate (you chose capability 4)

**Minimum role:** AI Administrator to upload, activate and create the instance.

**Say:** *Make this agent an AI Teammate.*

`make-ai-teammate` adds the hosting layer, the notification handlers and the deploy pipeline itself, asking for a run target (local or prod) and hosting. Two "leave your CLI" moments follow, both in your own terminal:

```
a365 setup all --aiteammate --m365 ...     # the command it shows you
a365 publish                               # produces manifest.zip
```

Then an admin uploads `manifest.zip` at **Microsoft 365 admin center → Agents → All agents → Upload custom agent**, activates it, and creates the instance (or you sideload it in Teams and click **Request Instance** for the admin to approve). Search for it in Teams; it also appears in the Copilot agent picker.

**Finish line: Reachable.**

---

## Stage 3: Govern with Purview DLP

**Minimum role:** Cloud Application Administrator for the Graph scope, Privileged Role Administrator for an S2S agent's app role, and a Purview role with DLP Compliance Management, such as Compliance Administrator, for the policy.

**Say:** *Add Purview DLP to my agent.*

Microsoft's `purview-dlp-integration` skill copies a guard into your agent, wires it before the model call, and sets `PURVIEW_DLP_ENABLED`. It asks whether to create a new DLP policy, use an existing one, or skip, and runs its scripts for the Graph grant and the policy; both need an administrator. It works for Python, Node.js or .NET.

Then, for Insider Risk visibility [admin]:

1. Purview → Settings → Audit: on.
2. Purview → Insider Risk Management → new policy from **Risky Agents (preview)**, indicator *Exposing agent to risky prompt*.
3. IRM settings → Defender XDR alert sharing: on.

**Verify:** send an ordinary message, then one containing a Luhn-valid test card such as `4111 1111 1111 1111`. Expect `[purview] uploadText -> BLOCKED` for the second and no model call. `allowed (... 0 policyAction(s) ...)` means no policy matches the app id yet. Allow up to an hour for a new policy and up to 24 hours for the first Insider Risk evaluation.

**Finish line: Governed.**

---

## Whenever

| You say | What happens |
|---|---|
| *Validate A365 code.* | Read-only diagnosis of telemetry, identity binding and live grants; offers fixes |
| *Add WorkIQ tools to this agent.* | Mail, calendar, Teams, SharePoint MCP servers; needs OBO |
| *Test this agent locally.* | Starts the agent and AgentsPlayground (AI Teammate path) |
| *Let me test this agent locally.* | Loopback-only dev channel for a blueprint agent: no tunnel, no tenant, no Teams. Off unless `A365_DEV_CHANNEL=true` |
| *Update the Agent 365 kit.* | Replaces only the kit's files with the latest release, or your organisation's mirror |
| *Check the kit prerequisites.* | The launcher's doctor, from the CLI |
| *Set the kit update source to …* | Pin updates to your own server or share, for the whole team |

Every skill is idempotent. Saying a phrase again on a half-done project finishes it rather than redoing it.

---

## The "leave your CLI" moments, all in one place

| When | Command | Minimum role | Why the CLI can't |
|---|---|---|---|
| Stage 1, registration | `a365 setup all …` (copy from the prompt) | Agent ID Administrator | Signs in through the Windows broker, which needs a real window |
| Stage 2, blueprint path | `a365 setup permissions bot` | Global Administrator | Same broker, for the OAuth2 grant, plus a `y/N` prompt |
| Stage 2, both paths | `a365 publish` (`--aiteammate true` on the blueprint path) | None | Block-buffers its output under chat tools and looks hung |
| Stage 2 and 3 | Teams Developer Portal, admin center, Purview | As in each stage | Portal-only; no API exists |

Everything else, including endpoint registration, the tunnel, the Purview grants and the kit's own updates, runs from inside your CLI.
