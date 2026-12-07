# Onboarding when an IAM team owns the blueprint

The usual onboarding runs `a365 setup all` as one person. That person creates the Entra blueprint, consents to its permissions and builds the agent. Many organisations do not let one developer hold all of those rights. Identity objects belong to an IAM team, and engineering receives only what it needs to build and run the agent.

The `iam-provisioning` add-on supports that split. The IAM team creates the blueprint from a printed list of requests, and a read-only check confirms the result. Engineering receives a hand-off file of identifiers. Its GitHub pipeline then signs in as the blueprint, with no secret, and creates the agent identity.

The kit's tools use only documented Microsoft Graph endpoints.

## Who does what

| Stage | Owner | Least role | How often |
|---|---|---|---|
| Blueprint, sponsor group, human owner and blueprint principal | IAM team | Agent ID Developer | Once per blueprint |
| Federated credential that trusts one GitHub repository and environment | IAM team | Agent ID Developer | Once per blueprint |
| Permissions agents inherit | IAM team | Agent ID Developer | Once per blueprint |
| Tenant-wide consent for those permissions | IAM team | AI Administrator, Cloud Application Administrator or Application Administrator | Once per blueprint |
| Readiness check | IAM team | Global Reader | Once per blueprint |
| Project configuration, the workflow and its variables | Engineering | None in Entra; admin access to the GitHub repository | Once per project |
| Agent identity | Engineering's pipeline | None: it signs in as the blueprint | Every agent |
| Registration of each new agent identity with Agent 365 | Engineering | Agent ID Developer (to be confirmed in a live run) | Every agent |
| Observability application role, only if export is still refused | An administrator, at engineering's request | Application Administrator | Rarely |
| Observability, Work IQ tools and hosting code | Engineering | None in Entra | Every agent |
| Package upload and activation | Microsoft 365 administrator | AI Administrator | Every agent |

A Global Administrator can do every IAM step alone; the roles above let the work be split. Agent ID Developer covers the blueprints a person creates; Agent ID Administrator covers every blueprint. Engineering never holds a role that can create blueprints or consent to permissions. The pipeline can do only what the blueprint was granted, and only from the named repository and environment.

Consent is the step that usually needs an administrator, and here it happens once per blueprint: every agent identity the pipeline creates afterwards inherits the consented permissions with no further approval. Telemetry needs no permission: each agent exports over the S2S route with an app-only token issued to its own identity.

Microsoft's Agent 365 pages name a Global Administrator for consent, because the `a365` CLI grants consent itself only when it detects that role. Microsoft Entra lets an AI Administrator, Cloud Application Administrator or Application Administrator grant delegated permissions on a blueprint, and the plan's consent link is authorised by Entra. In a live run of the standard path, an AI Administrator with no Global, Application or Cloud Application Administrator role granted a blueprint's consent from such a link. The IAM path itself has not yet been run without a Global Administrator.

## Before you start

- The kit in the agent's repository, as in the [Quick start](../README.md#quick-start).
- Node.js 18 or later, and the Azure CLI for the IAM team's check.
- For the IAM team: **Agent ID Developer** or **Agent ID Administrator**, and for consent an **AI Administrator**, **Cloud Application Administrator** or **Application Administrator**.
- A sponsor group. It must be a **Microsoft 365 group** or a **dynamic group**; Entra rejects an assigned security group as a sponsor.
- The GitHub repository that will run the pipeline, and its numeric id:

  ```bash
  gh api repos/OWNER/NAME --jq .id
  ```

## Part 1: the IAM team

1. **Print the plan.** It calls nothing; it lists every Graph request with the body to send.

   ```bash
   node .a365-kit/iam-provisioning.mjs --plan --name "Contoso Travel Blueprint" --sponsor-group <group id> --owner <user id> --repo contoso/travel-agent --repo-id <repository id> --scopes Mail.Send,Calendars.Read
   ```

   Add `--environment NAME` if the pipeline uses an environment other than `production`.

2. **Run the requests in order**, in Graph Explorer or with `Invoke-MgGraphRequest`. Record the blueprint's `id` and `appId` from step 1, and the principal's `id` from step 2; later steps need them.

3. **Grant consent.** Step 5 of the plan gives two routes: an admin consent link that an AI Administrator, Cloud Application Administrator or Application Administrator opens and accepts, or the same grants posted directly. The link is the safer default, because a person reviews each blueprint. Avoid giving an app `DelegatedPermissionGrant.ReadWrite.All` to do this unattended: that app could consent to anything in the tenant.

4. **Check the result and write the hand-off.** Sign in with `az login` with a read-only role such as Global Reader, then:

   ```bash
   node .a365-kit/iam-provisioning.mjs --check --blueprint-app-id <blueprint appId> --sponsor-group <group id> --repo contoso/travel-agent --repo-id <repository id> --scopes Mail.Send,Calendars.Read --write-handoff a365.handoff.json
   ```

   The check changes nothing. Each line reads `ok`, `WARNING` or `MISSING`, and each `MISSING` line names the plan step that fixes it. The hand-off file is written only when nothing is missing. Exit codes: 0 ready, 2 usage or sign-in problem, 3 not ready.

5. **Send `a365.handoff.json` to engineering.** It holds the tenant id, the blueprint's three ids, the sponsor group, the repository and environment, and the scopes. It holds no secret.

The check also warns about things that work but weaken the model, such as a client secret on the blueprint or a federated credential that would trust any repository.

## Part 2: engineering

1. **Point the project at the blueprint:**

   ```bash
   node .a365-kit/iam-provisioning.mjs --use-handoff a365.handoff.json
   ```

   This writes the blueprint into `a365.config.json` and `a365.generated.config.json`, so the kit's other skills find it, and prints the `gh variable set` commands for the repository. It refuses to replace a different value already in those files unless you add `--force`.

2. **Set the repository variables** it printed, filling in the agent's display name:

   ```bash
   gh variable set AGENT_DISPLAY_NAME --body "Contoso Travel Agent"
   ```

3. **Create and protect the GitHub environment** named in the hand-off, `production` unless the IAM team chose another. The federated credential trusts that environment only, so its protection rules decide who can get a blueprint token. In the repository's **Settings > Environments**, limit **Deployment branches and tags** to `main`, and add **Required reviewers** so a person approves each run. Without them, anyone with write access could run the workflow from any branch.

4. **Add the workflow.** Copy `.a365-kit/addons/iam-provisioning/references/register-agent.yml` to `.github/workflows/register-agent.yml`. The agent enters the Agent 365 registry when it is uploaded and activated in the Microsoft 365 admin center, as in the guide.

5. **Test it once without creating anything.** Add `--dry-run` to the last line, run the workflow from the **Actions** tab, and check that it signs in and reports what it would create. Then remove `--dry-run`.

6. **Run it for real.** The first run creates the agent identity and prints its id. Save the id, so later runs reuse that identity instead of creating another, and record it in the project:

   ```bash
   gh variable set AGENT_IDENTITY_ID --body <agent identity id>
   node .a365-kit/iam-provisioning.mjs --use-handoff a365.handoff.json --identity <agent identity id>
   ```

7. **Register the identity with Agent 365.** An Entra agent identity alone is not an Agent 365 agent, and telemetry from an unregistered identity is refused. In the project, run `a365 setup all --agent-registration-only`. It registers the agent and changes no permission, so it is the one `a365 setup` command this path uses.

8. **Carry on with the agent.** In your CLI, ask *Onboard this agent with separation of duties.* The CLI follows the add-on: it adds observability, Work IQ tools and hosting as usual, but never runs `a365 setup`. Where another skill would, it writes the request for the IAM team instead, such as a messaging endpoint to register or a new scope to consent.

9. **If telemetry is still rejected, request the observability role.** Telemetry needs no permission once the agent is registered. If export still returns 403 `insufficient_scope`, run `node .a365-kit/grant-observability.mjs --check` in the project and send the `--grant` command it prints to an Application Administrator. The pipeline cannot assign roles.

## Common errors

| Message | Cause and fix |
|---|---|
| `AADSTS70021`, `AADSTS700211` or `AADSTS700213` | The federated credential does not match the repository and environment. Repositories created on or after 15 July 2026 use a subject GitHub cannot rename, so the IAM team needs the claims expression the plan prints when given `--repo-id`. |
| `GitHub did not issue an OIDC token` | The job lacks `permissions: id-token: write`. |
| `No sponsor specified` | `AGENT_SPONSOR_GROUP_ID` is not set. |
| `Invalid sponsor group type` | The sponsor is an assigned security group. Use a Microsoft 365 or dynamic group. |
| `403` creating the identity | The blueprint lacks `AgentIdentity.CreateAsManager`, which Entra grants it on creation. Ask the IAM team to run `--check`. |
| `AGENT_IDENTITY_ID ... belongs to another blueprint` | The variable was copied from another project. Clear it or correct it. |

## Limits

- The kit prints the IAM team's requests and checks them; it does not make them. A mode that applies the plan for the IAM team is planned.
- The blueprint's own sign-in can create an agent identity and read one by id, but cannot list identities. That is why the pipeline keeps the identity's id in `AGENT_IDENTITY_ID`.
- The pipeline does not add the agent to the agent registry. Microsoft retired the Graph registry API it could use; the upload and activation in the admin center registers the agent.
- Assigning an application role, such as the observability role, needs an administrator. The pipeline cannot do it.
- A messaging endpoint, and any permission added later, are changes to the blueprint, so they go back to the IAM team.

## Verification

- Offline tests cover the plan, every check outcome, the hand-off file and the pipeline's calls against a simulated Microsoft Graph and GitHub.
- The read-only check ran against a live tenant on 12 October 2026 and reported the blueprint's owner, sponsors, principal, inheritable permissions and consent correctly.
- In a GitHub Copilot CLI 1.0.89 dry run, *Onboard this agent with separation of duties.* selected the add-on, which gave each team its commands and declined to run `a365 setup all`.
- On 13 October 2026 the pipeline ran live in GitHub Actions with `--dry-run`: GitHub's token was exchanged through a federated credential for a blueprint token with no secret, and the script found an existing agent identity and confirmed it belonged to the blueprint. It has not yet created an identity in a live tenant. Run it once with `--dry-run` first, as in step 5 above.
