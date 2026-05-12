"""pw-studio — FastAPI backend

Drop-in equivalent of the Node/Fastify backend.
Node.js must still be installed (used for: npx playwright codegen, npx cucumber-js).

Start:
    pip install -r requirements.txt
    python main.py          # or: uvicorn main:app --reload --port 3333
"""

import asyncio
import json
import os
import re
import time
import uuid as uuid_lib
from pathlib import Path
from typing import Optional

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

# ── Environment ───────────────────────────────────────────────────────────────
load_dotenv(Path(__file__).parent / ".env")

# ── App ───────────────────────────────────────────────────────────────────────
app = FastAPI(title="pw-studio", docs_url="/docs")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Paths ─────────────────────────────────────────────────────────────────────
BASE_DIR = Path(__file__).parent
DATA_DIR = BASE_DIR / "data"
FEATURES_DIR = DATA_DIR / "features"
STEPS_DIR = DATA_DIR / "steps"
META_FILE = DATA_DIR / "flows.json"
FRONTEND_DIST = BASE_DIR.parent / "frontend"

DATA_DIR.mkdir(exist_ok=True)
FEATURES_DIR.mkdir(exist_ok=True)
STEPS_DIR.mkdir(exist_ok=True)
if not META_FILE.exists():
    META_FILE.write_text("[]")

# Serve built frontend if it exists
if FRONTEND_DIST.exists():
    app.mount("/assets", StaticFiles(directory=str(FRONTEND_DIST)), name="static")


# ── Data helpers ──────────────────────────────────────────────────────────────
def load_flows() -> list:
    return json.loads(META_FILE.read_text(encoding="utf-8"))


def save_flows(flows: list) -> None:
    META_FILE.write_text(json.dumps(flows, indent=2), encoding="utf-8")


def utcnow() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ── Active state ──────────────────────────────────────────────────────────────
active_recording: Optional[dict] = None  # {id, process, flowName, appUrl, appContext}
active_run: Optional[dict] = None        # {id, process}


# ── WebSocket connection manager ──────────────────────────────────────────────
class ConnectionManager:
    def __init__(self):
        self._clients: set[WebSocket] = set()

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self._clients.add(ws)

    def disconnect(self, ws: WebSocket) -> None:
        self._clients.discard(ws)

    async def broadcast(self, event: str, data: dict) -> None:
        msg = json.dumps({"event": event, "data": data, "ts": int(time.time() * 1000)})
        dead: set[WebSocket] = set()
        for ws in self._clients:
            try:
                await ws.send_text(msg)
            except Exception:
                dead.add(ws)
        self._clients -= dead


manager = ConnectionManager()


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await manager.connect(ws)
    try:
        await ws.send_text(json.dumps({
            "event": "connected",
            "data": {
                "recording": active_recording["id"] if active_recording else None,
                "running": active_run["id"] if active_run else None,
            },
        }))
        while True:
            await ws.receive_text()  # keep-alive; client doesn't send messages
    except WebSocketDisconnect:
        manager.disconnect(ws)


# ── LLM abstraction ───────────────────────────────────────────────────────────
# Set LLM_PROVIDER to: anthropic (default) | openai | google
# Set LLM_MODEL to override the default model for the chosen provider.

async def call_llm(system_prompt: str, user_message: str) -> str:
    provider = os.getenv("LLM_PROVIDER", "anthropic").lower()
    model_override = os.getenv("LLM_MODEL")

    if provider == "openai":
        from openai import AsyncOpenAI
        client = AsyncOpenAI(api_key=os.getenv("OPENAI_API_KEY"))
        resp = await client.chat.completions.create(
            model=model_override or "gpt-4.1",
            max_tokens=4096,
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_message},
            ],
        )
        return resp.choices[0].message.content

    elif provider == "google":
        import google.generativeai as genai
        genai.configure(api_key=os.getenv("GOOGLE_API_KEY"))
        model = genai.GenerativeModel(
            model_name=model_override or "gemini-1.5-pro",
            system_instruction=system_prompt,
        )
        resp = await model.generate_content_async(user_message)
        return resp.text

    else:  # anthropic (default)
        from anthropic import AsyncAnthropic
        client = AsyncAnthropic(api_key=os.getenv("ANTHROPIC_API_KEY"))
        resp = await client.messages.create(
            model=model_override or "claude-sonnet-4-5",
            max_tokens=4096,
            system=system_prompt,
            messages=[{"role": "user", "content": user_message}],
        )
        return resp.content[0].text


SYSTEM_PROMPT = """You are a senior test automation engineer. Convert Playwright codegen output into clean Cucumber BDD feature files and TypeScript step definitions using the pw-craft library.

pw-craft helpers available on `this` in steps (PwCraftWorld):
- this.find   → ElementFinder  (byLabel, byRole, byTestId, byFormControl, byPlaceholder)
- this.action → ActionHelper   (click, fill, check, dragAndDrop, pressKey, hover)
- this.wait   → WaitHelper     (forVisible, forHidden, forAngularReady, forPageReady, forDomStability)
- this.assert → AssertHelper   (elementVisible, urlContains, textContains, elementChecked)
- this.nav    → Navigator      (goto, goBack, assertCurrentUrl, waitForUrl)
- SmartWaitHelper: forPageReady, forActionOutcome, forOneOf, forDomStability, isVisibleNow

CRITICAL RULES:
1. After every navigation: await smart.forPageReady({ timeout: 120_000 })
2. After click that may collapse/expand a section: await smart.forDomStability(3_000) — never assert state of the clicked element itself
3. Locator priority: byRole > byLabel > byTestId > byFormControl > byPlaceholder > byCSS
4. Steps must be reusable — no hardcoded values inside step bodies, use {string}/{int} parameters
5. Scenario names describe user intent ("User completes checkout") not UI actions ("Click submit button")
6. Flag any assertion on a clicked element that may leave the DOM — replace with outcome assertion

OUTPUT FORMAT — return valid JSON only, no markdown fences:
{
  "feature": "full .feature file content as a string",
  "steps": "full TypeScript steps file content as a string",
  "sharedSteps": "steps that should move to shared-steps.ts as a string",
  "summary": "2-3 sentence plain English summary of what was recorded"
}"""


async def convert_with_llm(
    codegen_output: str, flow_name: str, app_context: str, app_url: str
) -> dict:
    user_message = f"""Convert this Playwright codegen output to pw-craft BDD.

FLOW NAME: {flow_name}
APP URL: {app_url}
APPLICATION CONTEXT: {app_context}

CODEGEN OUTPUT:
```typescript
{codegen_output}
```"""

    raw = (await call_llm(SYSTEM_PROMPT, user_message)).strip()
    match = re.search(r"\{[\s\S]*\}", raw)
    if not match:
        raise ValueError("LLM did not return valid JSON")
    return json.loads(match.group())


# ── Request models ────────────────────────────────────────────────────────────
class StartRecordingBody(BaseModel):
    appUrl: str = "http://localhost:4200"
    flowName: str
    appContext: str = ""


class RunBody(BaseModel):
    flowIds: list[str] = []


class UpdateFlowBody(BaseModel):
    feature: Optional[str] = None
    steps: Optional[str] = None
    sharedSteps: Optional[str] = None
    flowName: Optional[str] = None
    appContext: Optional[str] = None


class ReconvertBody(BaseModel):
    appContext: str = ""


# ── API: List flows ───────────────────────────────────────────────────────────
@app.get("/api/flows")
async def list_flows():
    return load_flows()


# ── API: Get single flow ──────────────────────────────────────────────────────
@app.get("/api/flows/{flow_id}")
async def get_flow(flow_id: str):
    flow = next((f for f in load_flows() if f["id"] == flow_id), None)
    if not flow:
        raise HTTPException(status_code=404, detail="Not found")

    return {
        **flow,
        "feature": (FEATURES_DIR / f"{flow_id}.feature").read_text(encoding="utf-8")
            if (FEATURES_DIR / f"{flow_id}.feature").exists() else "",
        "steps": (STEPS_DIR / f"{flow_id}.steps.ts").read_text(encoding="utf-8")
            if (STEPS_DIR / f"{flow_id}.steps.ts").exists() else "",
        "sharedSteps": (STEPS_DIR / f"{flow_id}.shared.ts").read_text(encoding="utf-8")
            if (STEPS_DIR / f"{flow_id}.shared.ts").exists() else "",
    }


# ── API: Start recording ──────────────────────────────────────────────────────
@app.post("/api/recording/start")
async def start_recording(body: StartRecordingBody):
    global active_recording
    if active_recording:
        raise HTTPException(status_code=409, detail="A recording is already in progress")

    flow_id = str(uuid_lib.uuid4())
    codegen_file = str(DATA_DIR / f"{flow_id}.codegen.ts").replace("\\", "/")

    await manager.broadcast("recording:started", {
        "id": flow_id, "flowName": body.flowName, "appUrl": body.appUrl
    })

    proc = await asyncio.create_subprocess_shell(
        f'npx playwright codegen --target playwright-test --output "{codegen_file}" "{body.appUrl}"',
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env={**os.environ},
    )

    active_recording = {
        "id": flow_id,
        "process": proc,
        "flowName": body.flowName,
        "appUrl": body.appUrl,
        "appContext": body.appContext,
    }

    async def _stream():
        async def read_stdout():
            while chunk := await proc.stdout.read(1024):
                await manager.broadcast("recording:output", {"chunk": chunk.decode("utf-8", errors="replace")})

        async def read_stderr():
            while chunk := await proc.stderr.read(1024):
                await manager.broadcast("recording:log", {"msg": chunk.decode("utf-8", errors="replace")})

        await asyncio.gather(read_stdout(), read_stderr())
        await proc.wait()
        await manager.broadcast("recording:closed", {"code": proc.returncode})

    asyncio.create_task(_stream())

    flows = load_flows()
    flows.insert(0, {
        "id": flow_id,
        "flowName": body.flowName,
        "appUrl": body.appUrl,
        "appContext": body.appContext,
        "status": "recording",
        "createdAt": utcnow(),
        "lastRunAt": None,
        "lastRunStatus": None,
        "summary": "",
        "codegenFile": f"{flow_id}.codegen.ts",
    })
    save_flows(flows)

    return {"id": flow_id, "message": "Recording started — use the browser to record your flow, then click Stop"}


# ── API: Stop recording + convert ─────────────────────────────────────────────
@app.post("/api/recording/stop")
async def stop_recording():
    global active_recording
    if not active_recording:
        raise HTTPException(status_code=409, detail="No active recording")

    rec = dict(active_recording)
    flow_id = rec["id"]

    try:
        rec["process"].terminate()
        await asyncio.sleep(0.8)
        active_recording = None

        await manager.broadcast("recording:processing", {"id": flow_id})

        codegen_file = DATA_DIR / f"{flow_id}.codegen.ts"
        codegen_output = codegen_file.read_text(encoding="utf-8") if codegen_file.exists() else ""

        if not codegen_output.strip():
            flows = load_flows()
            flow = next((f for f in flows if f["id"] == flow_id), None)
            if flow:
                flow["status"] = "empty"
                save_flows(flows)
            return {"id": flow_id, "status": "empty", "message": "No actions were recorded"}

        provider = os.getenv("LLM_PROVIDER", "anthropic")
        await manager.broadcast("recording:converting", {
            "id": flow_id, "message": f"Asking {provider} to convert..."
        })
        converted = await convert_with_llm(
            codegen_output, rec["flowName"], rec["appContext"], rec["appUrl"]
        )

        (FEATURES_DIR / f"{flow_id}.feature").write_text(converted["feature"], encoding="utf-8")
        (STEPS_DIR / f"{flow_id}.steps.ts").write_text(converted["steps"], encoding="utf-8")
        if converted.get("sharedSteps"):
            (STEPS_DIR / f"{flow_id}.shared.ts").write_text(converted["sharedSteps"], encoding="utf-8")

        flows = load_flows()
        flow = next((f for f in flows if f["id"] == flow_id), None)
        if flow:
            flow["status"] = "ready"
            flow["summary"] = converted["summary"]
            flow["convertedAt"] = utcnow()
            save_flows(flows)

        await manager.broadcast("recording:done", {"id": flow_id, "summary": converted["summary"]})
        return {"id": flow_id, "status": "ready", "summary": converted["summary"]}

    except Exception as exc:
        active_recording = None
        await manager.broadcast("recording:error", {"id": flow_id, "error": str(exc)})
        raise HTTPException(status_code=500, detail=str(exc))


# ── API: Delete flow ──────────────────────────────────────────────────────────
@app.delete("/api/flows/{flow_id}")
async def delete_flow(flow_id: str):
    save_flows([f for f in load_flows() if f["id"] != flow_id])
    for p in [
        FEATURES_DIR / f"{flow_id}.feature",
        STEPS_DIR / f"{flow_id}.steps.ts",
        STEPS_DIR / f"{flow_id}.shared.ts",
        DATA_DIR / f"{flow_id}.codegen.ts",
    ]:
        p.unlink(missing_ok=True)
    return {"ok": True}


# ── API: Update flow (manual edits) ──────────────────────────────────────────
@app.put("/api/flows/{flow_id}")
async def update_flow(flow_id: str, body: UpdateFlowBody):
    flows = load_flows()
    flow = next((f for f in flows if f["id"] == flow_id), None)
    if not flow:
        raise HTTPException(status_code=404, detail="Not found")

    if body.flowName:
        flow["flowName"] = body.flowName
    if body.appContext is not None:
        flow["appContext"] = body.appContext
    flow["updatedAt"] = utcnow()
    save_flows(flows)

    if body.feature is not None:
        (FEATURES_DIR / f"{flow_id}.feature").write_text(body.feature, encoding="utf-8")
    if body.steps is not None:
        (STEPS_DIR / f"{flow_id}.steps.ts").write_text(body.steps, encoding="utf-8")
    if body.sharedSteps is not None:
        (STEPS_DIR / f"{flow_id}.shared.ts").write_text(body.sharedSteps, encoding="utf-8")

    return {"ok": True}


# ── API: Run flows ─────────────────────────────────────────────────────────────
@app.post("/api/run")
async def run_flows(body: RunBody):
    global active_run
    if active_run:
        raise HTTPException(status_code=409, detail="A run is already in progress")

    all_ready = [f for f in load_flows() if f["status"] == "ready"]
    to_run = [f for f in all_ready if f["id"] in body.flowIds] if body.flowIds else all_ready

    if not to_run:
        raise HTTPException(status_code=400, detail="No ready flows to run")

    run_id = str(uuid_lib.uuid4())
    await manager.broadcast("run:started", {
        "runId": run_id,
        "flows": [{"id": f["id"], "flowName": f["flowName"]} for f in to_run],
    })

    feature_paths = [str(FEATURES_DIR / f'{f["id"]}.feature').replace("\\", "/") for f in to_run]
    steps_paths = [str(STEPS_DIR / f'{f["id"]}.steps.ts').replace("\\", "/") for f in to_run]
    json_report = str(DATA_DIR / f"run-{run_id}.json").replace("\\", "/")
    temp_config = DATA_DIR / f"run-{run_id}.cjs"

    temp_config.write_text(
        "module.exports = {{\n"
        "  requireModule: ['ts-node/register'],\n"
        f"  require: [{', '.join(repr(p) for p in steps_paths)}],\n"
        f"  paths: [{', '.join(repr(p) for p in feature_paths)}],\n"
        f"  format: ['progress-bar', 'json:{json_report}'],\n"
        "  publishQuiet: true,\n"
        "}};\n",
        encoding="utf-8",
    )

    pw_studio_root = str(BASE_DIR.parent)
    proc = await asyncio.create_subprocess_shell(
        f'npx cucumber-js --config "{str(temp_config).replace(chr(92), "/")}"',
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
        cwd=pw_studio_root,
        env={**os.environ, "FORCE_COLOR": "0"},
    )

    active_run = {"id": run_id, "process": proc}

    async def _stream_and_finish():
        global active_run
        while chunk := await proc.stdout.read(1024):
            await manager.broadcast("run:output", {"runId": run_id, "chunk": chunk.decode("utf-8", errors="replace")})

        await proc.wait()
        active_run = None
        temp_config.unlink(missing_ok=True)

        results = None
        json_report_path = DATA_DIR / f"run-{run_id}.json"
        if json_report_path.exists():
            try:
                results = json.loads(json_report_path.read_text(encoding="utf-8"))
            except Exception:
                pass

        flows = load_flows()
        passed = proc.returncode == 0
        for f in to_run:
            flow = next((fl for fl in flows if fl["id"] == f["id"]), None)
            if flow:
                flow["lastRunAt"] = utcnow()
                flow["lastRunStatus"] = "passed" if passed else "failed"
        save_flows(flows)

        await manager.broadcast("run:done", {
            "runId": run_id,
            "exitCode": proc.returncode,
            "passed": passed,
            "results": results,
        })

    asyncio.create_task(_stream_and_finish())
    return {"runId": run_id, "message": f"Running {len(to_run)} flow(s)"}


# ── API: Stop run ─────────────────────────────────────────────────────────────
@app.post("/api/run/stop")
async def stop_run():
    global active_run
    if not active_run:
        raise HTTPException(status_code=409, detail="No active run")
    active_run["process"].terminate()
    active_run = None
    await manager.broadcast("run:stopped", {})
    return {"ok": True}


# ── API: Re-convert flow ──────────────────────────────────────────────────────
@app.post("/api/flows/{flow_id}/reconvert")
async def reconvert_flow(flow_id: str, body: ReconvertBody):
    flows = load_flows()
    flow = next((f for f in flows if f["id"] == flow_id), None)
    if not flow:
        raise HTTPException(status_code=404, detail="Not found")

    codegen_file = DATA_DIR / flow["codegenFile"]
    if not codegen_file.exists():
        raise HTTPException(status_code=400, detail="Original codegen file missing")

    codegen_output = codegen_file.read_text(encoding="utf-8")
    provider = os.getenv("LLM_PROVIDER", "anthropic")
    await manager.broadcast("recording:converting", {
        "id": flow_id, "message": f"Reconverting with {provider}..."
    })

    try:
        converted = await convert_with_llm(
            codegen_output,
            flow["flowName"],
            body.appContext or flow.get("appContext", ""),
            flow["appUrl"],
        )

        (FEATURES_DIR / f"{flow_id}.feature").write_text(converted["feature"], encoding="utf-8")
        (STEPS_DIR / f"{flow_id}.steps.ts").write_text(converted["steps"], encoding="utf-8")
        if converted.get("sharedSteps"):
            (STEPS_DIR / f"{flow_id}.shared.ts").write_text(converted["sharedSteps"], encoding="utf-8")

        flow["summary"] = converted["summary"]
        flow["status"] = "ready"
        flow["convertedAt"] = utcnow()
        save_flows(flows)

        await manager.broadcast("recording:done", {"id": flow_id, "summary": converted["summary"]})
        return {"ok": True, "summary": converted["summary"]}

    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


# ── SPA fallback ──────────────────────────────────────────────────────────────
@app.get("/{full_path:path}")
async def spa_fallback(full_path: str):
    index = FRONTEND_DIST / "index.html"
    if index.exists():
        return FileResponse(str(index))
    return JSONResponse(
        {"message": "Frontend not built. Open frontend/index.html directly in your browser."},
        status_code=200,
    )


# ── Entry point ───────────────────────────────────────────────────────────────
if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("PORT", "3333"))
    provider = os.getenv("LLM_PROVIDER", "anthropic")
    default_models = {"anthropic": "claude-sonnet-4-5", "openai": "gpt-4.1", "google": "gemini-1.5-pro"}
    model = os.getenv("LLM_MODEL") or default_models.get(provider, "unknown")
    key_names = {"anthropic": "ANTHROPIC_API_KEY", "openai": "OPENAI_API_KEY", "google": "GOOGLE_API_KEY"}

    print(f"\n  pw-studio (FastAPI) running on http://localhost:{port}")
    print(f"  API docs         : http://localhost:{port}/docs")
    print(f"  LLM provider     : {provider} ({model})")
    print(f"  API key env      : {key_names.get(provider, 'unknown')}\n")

    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=False)
