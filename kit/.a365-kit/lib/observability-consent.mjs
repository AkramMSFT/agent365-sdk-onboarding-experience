import { stripVTControlCharacters } from 'node:util';

export const OBSERVABILITY_CONSENT_MESSAGE =
  'Custom permission configuration requires tenant admin action.\n' +
  'An administrator must grant the blueprint consent for maven-prod [Agent365.Observability.OtelWrite] via the Entra portal.';

const detail = OBSERVABILITY_CONSENT_MESSAGE.split('\n')[1].toLowerCase();
const maximumRetainedCharacters = 16_384;

export function createConsentDetector() {
  let recent = '';
  let pending = false;
  return {
    accept(text) {
      if (pending) return;
      const combined = recent + text;
      const normalized = stripVTControlCharacters(combined).replace(/\s+/gu, ' ').toLowerCase();
      // The resource-specific sentence is sufficient if the generic heading is on another stream.
      pending = normalized.includes(detail);
      recent = pending ? '' : combined.slice(-maximumRetainedCharacters);
    },
    get pending() { return pending; }
  };
}

// a365 CLI 2.0 stopped requesting this permission: a registered agent exports over the S2S
// route with an app-only token. Older CLIs still print the request, so the note says why it
// is not a blocker and when the grant tool still applies.
export function observabilityConsentGuidance() {
  return [
    '[Agent 365 kit] The maven-prod OtelWrite consent message is not a blocker.',
    'Agent 365 telemetry is exported over the S2S route with a token issued to the agent itself, and a',
    'registered blueprint agent or AI Teammate needs no Agent365.Observability.OtelWrite permission.',
    'a365 CLI 2.0 and later no longer ask for it; update with: dotnet tool update -g Microsoft.Agents.A365.DevTools.Cli',
    'If span export returns 403, first make sure the agent is registered: a365 setup all --agent-registration-only',
    'Only if it still returns 403 insufficient_scope, or the agent exports on the delegated route, follow the',
    'grant-observability-access add-on: node .a365-kit/grant-observability.mjs --check',
    'Guide: .a365-kit/shared/observability-access-package.md'
  ].join('\n') + '\n';
}
