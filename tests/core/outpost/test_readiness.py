from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import httpx
import pytest
from tests.core.outpost.test_delivery import BINDING, WAKE, Owner

from outfitter.dispatch.core.outpost_feed import OutpostFeed
from outfitter.dispatch.core.outpost_models import Wake
from outfitter.dispatch.core.outpost_owner import ClaudeOwner
from outfitter.dispatch.core.outpost_runner import RunLedger, deliver_wakes


@pytest.mark.asyncio
async def test_failed_provider_keeps_wake_unclaimed_until_same_owner_recovers(
    tmp_path: Path,
) -> None:
    class RecoveringOwner(Owner):
        ready = False
        checks = 0

        async def outpost_readiness(self, wake: Wake) -> str | None:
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
        assert await asyncio.wait_for(owner.outpost_readiness(WAKE), 3) is not None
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
 if value['request']['subtype']=='mcp_status':
  checks+=1
  server={'name':'Outpost','status':'connected' if checks==1 else 'pending',
          'tools':[{'name':'outpost_thread_get'}]}
  result={'mcpServers':[server]}
 else:
  result={'content':[{'type':'text','text':json.dumps({'message':{'id':'ask-1'}})}]}
 print(json.dumps({'type':'control_response','response':{'subtype':'success','request_id':'unrelated','response':{},'subtype':'invalid'}}),flush=True)
 print(json.dumps({'type':'control_response','response':{'subtype':'success','request_id':value['request_id'],'response':result}}),flush=True)
"""
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-c", script, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE
    )
    owner = ClaudeOwner("fixture", process)
    try:
        assert await asyncio.wait_for(owner.outpost_readiness(WAKE), 3) is None
        assert await asyncio.wait_for(owner.outpost_readiness(WAKE), 3) is not None
    finally:
        await owner.stop()


@pytest.mark.asyncio
async def test_failed_readiness_after_revalidation_creates_no_receipt_or_claim(
    tmp_path: Path,
) -> None:
    class DisconnectingOwner(Owner):
        checks = 0

        async def outpost_readiness(self, wake: Wake) -> str | None:
            self.checks += 1
            return "Outpost MCP connection failed"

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
    assert owner.checks == 1
    assert claims == 0
    assert owner.messages == []
    assert ledger.state(WAKE.id) is None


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
        assert await owner.outpost_readiness(WAKE) is not None
        assert not owner.pending
        assert owner.running
    finally:
        await owner.stop()


@pytest.mark.asyncio
async def test_completed_delivery_reports_even_when_current_mcp_is_unavailable(
    tmp_path: Path,
) -> None:
    class DisconnectedOwner(Owner):
        async def outpost_readiness(self, wake: Wake) -> str | None:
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


@pytest.mark.asyncio
async def test_reconnect_requests_exact_server_and_reads_through_same_process() -> None:
    script = """
import json,sys
connected=False
for line in sys.stdin:
 value=json.loads(line); request=value['request']
 if request['subtype']=='mcp_status':
  result={'mcpServers':[{'name':'Outpost','status':'connected' if connected else 'failed',
                        'tools':[{'name':'outpost_thread_get'}]}]}
 elif request['subtype']=='mcp_reconnect':
  assert request=={'subtype':'mcp_reconnect','serverName':'Outpost'}
  connected=True; result={}
 else:
  assert connected
  assert request=={'subtype':'mcp_call','tool':'mcp__Outpost__outpost_thread_get',
                   'arguments':{'id':'ask-1'},'check_permissions':True,
                   'result_not_for_model':True}
  result={'content':[{'type':'text','text':json.dumps({'message':{'id':'ask-1'}})}]}
 print(json.dumps({'type':'control_response','response':{'subtype':'success',
        'request_id':value['request_id'],'response':result}}),flush=True)
"""
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-c", script, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE
    )
    owner = ClaudeOwner("fixture", process)
    try:
        assert await asyncio.wait_for(owner.outpost_readiness(WAKE), 3) is None
        assert not owner.pending
    finally:
        await owner.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["expired-session", "tool-error", "wrong-thread"])
async def test_connected_catalog_does_not_allow_an_unreadable_wake(failure: str) -> None:
    script = """
import json,sys
for line in sys.stdin:
 value=json.loads(line); request=value['request']
 reply={'subtype':'success','request_id':value['request_id']}
 if request['subtype']=='mcp_status':
  reply['response']={'mcpServers':[{'name':'Outpost','status':'connected',
                                  'tools':[{'name':'outpost_thread_get'}]}]}
 elif FAILURE=='expired-session':
  reply.update(subtype='error',error='HTTP404 session expired')
 elif FAILURE=='tool-error':
  reply['response']={'isError':True,'content':[{'type':'text','text':'Access denied'}]}
 else:
  reply['response']={'content':[{'type':'text','text':json.dumps({'message':{'id':'other'}})}]}
 print(json.dumps({'type':'control_response','response':reply}),flush=True)
""".replace("FAILURE", repr(failure))
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-c", script, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE
    )
    owner = ClaudeOwner("fixture", process)
    try:
        assert await asyncio.wait_for(owner.outpost_readiness(WAKE), 3) is not None
        assert not owner.pending
        assert owner.running
    finally:
        await owner.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("existing,stage", [(False, "read"), (True, "read"), (False, "prepare")])
async def test_pause_during_preclaim_checks_never_reserves_and_preserves_old_attempts(
    tmp_path: Path,
    existing: bool,
    stage: str,
) -> None:
    paused = tmp_path / "paused"
    owner = Owner()

    class PausingLedger(RunLedger):
        def reserve(self, wake: Wake) -> None:
            super().reserve(wake)
            if stage == "prepare":
                paused.touch()
                owner.running = False

    class PausingOwner(Owner):
        async def outpost_readiness(self, wake: Wake) -> str | None:
            if stage == "read":
                paused.touch()
                self.running = False
            return None

    owner = PausingOwner()
    ledger = PausingLedger(tmp_path)
    if existing:
        ledger.reserve(WAKE)
    claims = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal claims
        if request.method == "POST":
            claims += 1
        return httpx.Response(
            200, json={"status": "active", "wakes": [WAKE.model_dump(by_alias=True)]}
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await deliver_wakes(
            OutpostFeed(client, "https://test", "https://test/mcp", "token"),
            BINDING,
            owner,
            ledger,
            tmp_path,
            lambda message: None,
        )
    assert claims == 0
    assert owner.messages == []
    assert ledger.state(WAKE.id) == ("prepared" if existing else None)


@pytest.mark.asyncio
async def test_malformed_correlated_control_preserves_reader_and_later_turn_results() -> None:
    script = """
import json,sys
first=True
for line in sys.stdin:
 value=json.loads(line)
 if value['type']=='user':
  result={'type':'result','session_id':'fixture','is_error':False}
 else:
  request=value['request']; reply={'request_id':value['request_id'],'subtype':'success'}
  if first:
   first=False; reply['subtype']='malformed'
  elif request['subtype']=='mcp_status':
   reply['response']={'mcpServers':[{'name':'Outpost','status':'connected',
                                   'tools':[{'name':'outpost_thread_get'}]}]}
  else:
   reply['response']={'content':[{'type':'text','text':json.dumps({'message':{'id':'ask-1'}})}]}
  result={'type':'control_response','response':reply}
 print(json.dumps(result),flush=True)
"""
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-c", script, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE
    )
    owner = ClaudeOwner("fixture", process)
    try:
        assert await asyncio.wait_for(owner.outpost_readiness(WAKE), 3) is not None
        assert owner.running
        assert not owner.stream_failed
        await asyncio.wait_for(owner.submit("synthetic turn"), 3)
        assert not owner.pending
        assert await asyncio.wait_for(owner.outpost_readiness(WAKE), 3) is None
    finally:
        await owner.stop()
