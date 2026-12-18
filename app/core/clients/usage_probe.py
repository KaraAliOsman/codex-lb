from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable

import aiohttp

from app.core.clients.codex import CodexClient, CodexTransportError, create_codex_session, release_codex_response
from app.core.clients.codex_version import get_codex_version_cache
from app.core.clients.http import lease_http_session
from app.core.clients.native_egress import (
    NativeEgressError,
    NativeEgressRequest,
    NativeEgressUnavailable,
    discover_native_egress_client,
)
from app.core.clients.proxy import _codex_response_status, build_codex_user_agent
from app.core.config.settings import get_settings
from app.core.openai.host_models import resolve_default_host_model
from app.core.upstream_proxy import ResolvedUpstreamRoute
from app.core.utils.shared_future import _await_cleanup_deferring_cancellation

_PROBE_CLEANUP_TIMEOUT_SECONDS = 5.0


async def _bounded_cleanup(awaitable: Awaitable[object]) -> None:
    deadline = asyncio.timeout(_PROBE_CLEANUP_TIMEOUT_SECONDS)
    try:
        async with deadline:
            await awaitable
    except TimeoutError:
        if not deadline.expired():
            raise


async def send_usage_probe(
    *,
    access_token: str,
    chatgpt_account_id: str | None,
    route: ResolvedUpstreamRoute | None,
    model: str | None = None,
) -> int:
    """Wake one account's limiter without selection or cross-account fallback."""
    base = get_settings().upstream_base_url.rstrip("/")
    if "/backend-api" not in base:
        base = f"{base}/backend-api"
    url = f"{base}/codex/responses"
    client_version = get_codex_version_cache().cached_version_or_default()
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Accept": "text/event-stream",
        "Content-Type": "application/json",
        "originator": "codex_cli_rs",
        "User-Agent": build_codex_user_agent(client_version),
    }
    if chatgpt_account_id and not chatgpt_account_id.startswith(("email_", "local_")):
        headers["chatgpt-account-id"] = chatgpt_account_id
    body = {
        "model": model or resolve_default_host_model(),
        "instructions": "Respond with a single dot.",
        "input": [{"role": "user", "content": [{"type": "input_text", "text": "."}]}],
        "tools": [],
        "parallel_tool_calls": False,
        "stream": True,
        "store": False,
    }
    timeout = aiohttp.ClientTimeout(total=30.0, sock_connect=10.0)
    try:
        if route is not None:
            client = CodexClient(create_codex_session())
            response = None
            try:
                response = await client.request(
                    "POST",
                    url,
                    route=route,
                    headers=headers,
                    json=body,
                    timeout=timeout,
                    buffer_response=False,
                )
                return _codex_response_status(response)
            finally:
                try:
                    if response is not None:
                        cancellation = await _await_cleanup_deferring_cancellation(
                            _bounded_cleanup(release_codex_response(response))
                        )
                        if cancellation is not None:
                            raise cancellation
                finally:
                    cancellation = await _await_cleanup_deferring_cancellation(_bounded_cleanup(client.close()))
                    if cancellation is not None:
                        raise cancellation
        native_client = discover_native_egress_client()
        if native_client is not None:
            try:
                async with await native_client.request(
                    NativeEgressRequest(
                        method="POST",
                        url=url,
                        headers=headers,
                        body=json.dumps(body).encode("utf-8"),
                        timeout_seconds=30.0,
                        connect_timeout_seconds=10.0,
                    )
                ) as native_resp:
                    return native_resp.status
            except NativeEgressUnavailable:
                pass
            except NativeEgressError:
                return 0
        async with lease_http_session() as session:
            async with session.post(url, headers=headers, json=body, timeout=timeout) as response:
                # Receipt of headers is enough to wake the limiter.
                return response.status
    except (aiohttp.ClientError, asyncio.TimeoutError, CodexTransportError):
        # Transport exceptions may contain proxy credentials; never log them.
        return 0
