from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import httpx
import pytest
from tests.core.outpost.test_delivery import BINDING, WAKE, Owner

from outfitter.dispatch.core.outpost_feed import OutpostFeed
from outfitter.dispatch.core.outpost_owner import ClaudeOwner
from outfitter.dispatch.core.outpost_runner import RunLedger, deliver_wakes


@pytest.mark.asyncio
async def test_failed_provider_keeps_wake_unclaimed_until_same_owner_recovers(
    tmp_path: Path,
) -> None:
    class RecoveringOwner(Owner):
        ready = False
        checks = 0

        async def outpost_readiness(self) -> str | None:
            self.checks += 1
            return None if self.ready else "Outpost MCP connection failed"

    owner = RecoveringOwner()
    ledger = RunLedger(tmp_path)
    reports: list[str] = []
    claims = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal claims
        if request.url.path.endswith("/reserve"):
            claims += 1
            assert owner.ready
            return httpx.Response(200, json={"reserved": True})
        if request.method == "POST":
            owner.running = False
            return httpx.Response(200, json={"recorded": True})
        return httpx.Response(
            200, json={"status": "active", "wakes": [WAKE.model_dump(by_alias=True)]}
        )

    async def restore() -> None:
        while len(reports) == 0:
            await asyncio.sleep(0)
        assert claims == 0
        assert ledger.state(WAKE.id) is None
        assert owner.messages == []
        owner.ready = True

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await asyncio.gather(
            deliver_wakes(
                OutpostFeed(client, "https://test", "https://test/mcp", "token"),
                BINDING,
                owner,
                ledger,
                tmp_path,
                reports.append,
            ),
            restore(),
        )
    assert claims == 1
    assert len(owner.messages) == 1
    assert owner.checks >= 2
    assert ledger.state(WAKE.id) == "completed"
    assert "MCP" in reports[0] and "held" in reports[0]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status,tools",
    [("failed", []), ("connected", []), ("pending", [{"name": "outpost_thread_get"}])],
)
async def test_live_control_status_requires_connection_and_thread_read_tool(
    status: str, tools: list[dict[str, str]]
) -> None:
    script = """
import json,sys
for line in sys.stdin:
 value=json.loads(line)
 if value['type']!='control_request': continue
 request=value['request']
 response={'mcpServers':[{'name':'Outpost','status':STATUS,'tools':TOOLS}]}
 print(json.dumps({'type':'control_response','response':{'subtype':'success','request_id':value['request_id'],'response':response}}),flush=True)
""".replace("STATUS", repr(status)).replace("TOOLS", repr(tools))
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-c", script, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE
    )
    owner = ClaudeOwner("fixture", process)
    try:
        assert await asyncio.wait_for(owner.outpost_readiness(), 3) is not None
        assert not owner.pending
    finally:
        await owner.stop()


@pytest.mark.asyncio
async def test_control_responses_are_correlated_and_status_is_refreshed() -> None:
    script = """
import json,sys
checks=0
for line in sys.stdin:
 value=json.loads(line)
 if value['type']!='control_request': continue
 checks+=1
 server={'name':'Outpost','status':'connected' if checks==1 else 'pending',
         'tools':[{'name':'outpost_thread_get'}]}
 result={'mcpServers':[server]}
 print(json.dumps({'type':'control_response','response':{'subtype':'success','request_id':'unrelated','response':{},'subtype':'invalid'}}),flush=True)
 print(json.dumps({'type':'control_response','response':{'subtype':'success','request_id':value['request_id'],'response':result}}),flush=True)
"""
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-c", script, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE
    )
    owner = ClaudeOwner("fixture", process)
    try:
        assert await asyncio.wait_for(owner.outpost_readiness(), 3) is None
        assert await asyncio.wait_for(owner.outpost_readiness(), 3) is not None
    finally:
        await owner.stop()


@pytest.mark.asyncio
async def test_connection_lost_during_prepared_wait_does_not_claim(tmp_path: Path) -> None:
    class DisconnectingOwner(Owner):
        checks = 0

        async def outpost_readiness(self) -> str | None:
            self.checks += 1
            return None if self.checks == 1 else "Outpost MCP connection failed"

    owner = DisconnectingOwner()
    ledger = RunLedger(tmp_path)
    claims = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal claims
        if request.method == "POST":
            claims += 1
        return httpx.Response(
            200, json={"status": "active", "wakes": [WAKE.model_dump(by_alias=True)]}
        )

    def report(message: str) -> None:
        owner.running = False

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await deliver_wakes(
            OutpostFeed(client, "https://test", "https://test/mcp", "token"),
            BINDING,
            owner,
            ledger,
            tmp_path,
            report,
        )
    assert owner.checks == 2
    assert claims == 0
    assert owner.messages == []
    assert ledger.state(WAKE.id) == "prepared"


@pytest.mark.asyncio
async def test_control_timeout_holds_readiness_without_marking_provider_input(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from outfitter.dispatch.core import outpost_owner

    monkeypatch.setattr(outpost_owner, "CONTROL_TIMEOUT_SECONDS", 0.01)
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        "import sys;sys.stdin.read()",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )
    owner = ClaudeOwner("fixture", process)
    try:
        assert await owner.outpost_readiness() is not None
        assert not owner.pending
        assert owner.running
    finally:
        await owner.stop()


@pytest.mark.asyncio
async def test_completed_delivery_reports_even_when_current_mcp_is_unavailable(
    tmp_path: Path,
) -> None:
    class DisconnectedOwner(Owner):
        async def outpost_readiness(self) -> str | None:
            raise AssertionError("completed provider input must not wait for MCP readiness")

    owner = DisconnectedOwner()
    ledger = RunLedger(tmp_path)
    ledger.reserve(WAKE)
    ledger.submitted(WAKE.id)
    ledger.complete(WAKE.id)
    reports = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal reports
        if request.method == "POST":
            reports += 1
            owner.running = False
            return httpx.Response(200, json={"recorded": True})
        return httpx.Response(200, json={"status": "active", "wakes": []})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await deliver_wakes(
            OutpostFeed(client, "https://test", "https://test/mcp", "token"),
            BINDING,
            owner,
            ledger,
            tmp_path,
            lambda message: None,
        )
    assert reports == 1
    assert owner.messages == []
    assert ledger.receipt(WAKE.id).reported
