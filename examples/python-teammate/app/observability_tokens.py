from __future__ import annotations

import asyncio
import base64
import json
import logging
import threading
import time
from typing import Any, Callable

import msal

logger = logging.getLogger(__name__)

OBSERVABILITY_APP_ID = "9b975845-388f-4429-889e-eab1ef63949c"
OBSERVABILITY_SCOPE = f"api://{OBSERVABILITY_APP_ID}/.default"
OBSERVABILITY_AUDIENCES = {f"api://{OBSERVABILITY_APP_ID}", OBSERVABILITY_APP_ID}
SERVE_SKEW_SECONDS = 60
REFRESH_SKEW_SECONDS = 300
FAILURE_BACKOFF_SECONDS = 60


def access_token(response: Any) -> str | None:
    value = response if isinstance(response, str) else getattr(response, "token", None)
    return value if isinstance(value, str) and value.strip() else None


def runtime_identity(context: Any) -> tuple[str, str] | None:
    recipient = getattr(context.activity, "recipient", None)
    agent_id = getattr(recipient, "agentic_app_id", None)
    tenant_id = getattr(recipient, "tenant_id", None)
    if not all(isinstance(value, str) and value.strip() for value in (agent_id, tenant_id)):
        return None
    return agent_id, tenant_id


def _acquire(tenant_id: str, agent_id: str, assertion: str) -> dict:
    app = msal.ConfidentialClientApplication(
        agent_id,
        client_credential={"client_assertion": lambda: assertion},
        authority=f"https://login.microsoftonline.com/{tenant_id}",
    )
    return app.acquire_token_for_client(scopes=[OBSERVABILITY_SCOPE])


def _claims(token: str) -> dict:
    payload = token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))


class AppTokenResolver:
    """App-only observability tokens per agent identity, for export over the S2S route.

    The S2S route rejects delegated tokens, so telemetry never uses the turn's user token.
    The hosting connection, which holds the blueprint credential, issues an FMI assertion for
    the turn's agent identity, and the identity exchanges it for an Observability API token.
    The exporter calls `resolve` synchronously on its own thread, so each turn awaits
    `prefetch` first and `resolve` only reads the cache.
    """

    def __init__(self, acquire: Callable[[str, str, str], dict] = _acquire, clock: Callable[[], float] = time.time):
        self._acquire = acquire
        self._clock = clock
        self._tokens: dict[tuple[str, str], tuple[str, float]] = {}
        self._failures: dict[tuple[str, str], float] = {}
        self._lock = threading.Lock()

    def resolve(self, agent_id: str, tenant_id: str) -> str | None:
        return self._cached(agent_id, tenant_id, SERVE_SKEW_SECONDS)

    def _cached(self, agent_id: str, tenant_id: str, skew: float) -> str | None:
        if not agent_id or not tenant_id:
            return None
        with self._lock:
            cached = self._tokens.get((tenant_id.lower(), agent_id.lower()))
        return cached[0] if cached and self._clock() < cached[1] - skew else None

    async def prefetch(self, connection_manager: Any, tenant_id: str, agent_id: str) -> None:
        if not tenant_id or not agent_id or self._cached(agent_id, tenant_id, REFRESH_SKEW_SECONDS):
            return
        key = (tenant_id.lower(), agent_id.lower())
        with self._lock:
            retry_after = self._failures.get(key)
        if retry_after and self._clock() < retry_after:
            return
        try:
            connection = connection_manager.get_default_connection()
            assertion = await connection.get_agentic_application_token(tenant_id, agent_id)
            if not assertion:
                raise RuntimeError("the hosting connection issued no assertion for this agent identity")
            result = await asyncio.to_thread(self._acquire, tenant_id, agent_id, assertion)
            token = result.get("access_token")
            if not token:
                raise RuntimeError(f"token request failed: {result.get('error')}")
            claims = _claims(token)
            if "scp" in claims:
                raise RuntimeError("the token is delegated, which the S2S route rejects")
            client = str(claims.get("azp") or claims.get("appid") or "").lower()
            if client != agent_id.lower() or str(claims.get("tid", "")).lower() != tenant_id.lower():
                raise RuntimeError("the token's client or tenant does not match the exporting agent")
            if str(claims.get("aud", "")) not in OBSERVABILITY_AUDIENCES:
                raise RuntimeError("the token's audience is not the Observability API")
            expires_at = float(claims.get("exp") or self._clock() + float(result.get("expires_in", 0)))
            with self._lock:
                self._tokens[key] = (token, expires_at)
                self._failures.pop(key, None)
        except Exception:
            with self._lock:
                self._failures[key] = self._clock() + FAILURE_BACKOFF_SECONDS
            raise

    def clear(self) -> None:
        with self._lock:
            self._tokens.clear()
            self._failures.clear()


# Shared by the host and the exporter: import it from this module, never from __main__.
OBS_TOKENS = AppTokenResolver()
token_resolver = OBS_TOKENS.resolve
