"""
Tri-Mem frontend API and live orchestration server.

This module serves the dashboard, exposes task metadata, and wires the current
single-agent backend into an async run/session API that the frontend can stream
from with progressive updates.
"""
from __future__ import annotations

import copy
import glob
import json
import os
import re
import sys
import threading
import time
import uuid
from typing import Any

from flask import (
    Flask,
    Response,
    abort,
    jsonify,
    request,
    send_from_directory,
    stream_with_context,
)
from flask_cors import CORS

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

from benchmarks.novacorp_audit_sim import TASK_TEMPLATES
from configs.settings import FRONTEND_PORT, MAX_AGENT_TURNS

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.config["JSON_SORT_KEYS"] = False
CORS(app)

LOGS_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "logs")
FRONTEND_DIR = os.path.dirname(__file__)
FINAL_RUN_STATES = {"completed", "failed"}
RUNS: dict[str, dict[str, Any]] = {}
RUNS_LOCK = threading.Lock()
RUN_TTL_SECONDS = 60 * 30
MAX_STORED_RUNS = 64

AVAILABLE_AGENTS = [
    {"id": "baseline", "label": "Baseline Agent", "description": "Text-only control agent"},
    {"id": "rag", "label": "RAG Agent", "description": "Retrieval-augmented variant"},
    {"id": "visual_bus", "label": "Visual Bus Agent", "description": "Context-visualization variant"},
    {"id": "visual_bus_rag", "label": "Visual Bus + RAG Agent", "description": "Combined retrieval and visual context"},
    {"id": "msa", "label": "MSA Agent", "description": "Policy-aware experimental variant"},
]
AVAILABLE_AGENT_IDS = {agent["id"] for agent in AVAILABLE_AGENTS}


def _is_terminal_run(run: dict[str, Any]) -> bool:
    return run.get("status") in FINAL_RUN_STATES


def _prune_runs_locked(now: float | None = None):
    now = now or time.time()
    expired = [
        run_id
        for run_id, run in RUNS.items()
        if _is_terminal_run(run) and now - run.get("updated_at", now) > RUN_TTL_SECONDS
    ]
    for run_id in expired:
        RUNS.pop(run_id, None)

    if len(RUNS) <= MAX_STORED_RUNS:
        return

    terminal_runs = sorted(
        (
            (run_id, run.get("updated_at", 0.0))
            for run_id, run in RUNS.items()
            if _is_terminal_run(run)
        ),
        key=lambda item: item[1],
    )
    while len(RUNS) > MAX_STORED_RUNS and terminal_runs:
        run_id, _ = terminal_runs.pop(0)
        RUNS.pop(run_id, None)


def _tokenize(text: str) -> list[str]:
    return re.findall(r"[a-z0-9_]+", (text or "").lower())


def _metrics_from_turns(turns: list[dict[str, Any]]) -> dict[str, Any]:
    total_tokens = sum((turn.get("tokens_in", 0) + turn.get("tokens_out", 0)) for turn in turns)
    return {
        "total_turns": len(turns),
        "total_tokens": total_tokens,
        "syntactic_errors": sum(1 for turn in turns if turn.get("syntactic_error")),
        "spatial_hallucinations": sum(1 for turn in turns if turn.get("spatial_hallucination")),
        "cost_usd": 0.0,
        "duration_s": 0.0,
    }


def _serialize_task(task: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": task["id"],
        "type": task["type"],
        "goal": task["goal"],
        "template_goal": task.get("template_goal", task["goal"]),
        "num_steps": len(task["solution_steps"]),
    }


def _build_response_text(task: dict[str, Any], result, agent_name: str) -> str:
    turns = result.turns or []
    last_observation = turns[-1]["observation"] if turns else "No environment feedback was produced."
    template_goal = task.get("template_goal", task["goal"])
    if result.success:
        return (
            f"TriMem routed your prompt into the '{task['type']}' workflow based on the template "
            f"'{template_goal}'. The {agent_name} agent completed the task in {result.total_turns} turns. "
            f"Final environment update: {last_observation}"
        )
    return (
        f"TriMem routed your prompt into the '{task['type']}' workflow based on the template "
        f"'{template_goal}', but the {agent_name} agent did not complete it. "
        f"Last environment update: {last_observation}"
    )


def _match_task_template(prompt: str, preferred_task_id: str | None = None) -> dict[str, Any]:
    prompt_tokens = _tokenize(prompt)
    if preferred_task_id:
        direct_match = next((task for task in TASK_TEMPLATES if task["id"] == preferred_task_id), None)
        if direct_match:
            template_tokens = _tokenize(direct_match["goal"])
            # Only force a preferred task when the prompt is empty or still
            # semantically identical to that template. This prevents stale
            # client-side task ids from overriding a newly typed prompt.
            if not prompt_tokens or prompt_tokens == template_tokens:
                return copy.deepcopy(direct_match)

    if not prompt_tokens:
        return copy.deepcopy(TASK_TEMPLATES[0])

    best_task = TASK_TEMPLATES[0]
    best_score = -1
    for task in TASK_TEMPLATES:
        task_tokens = set(_tokenize(task["goal"]) + _tokenize(task["type"]) + _tokenize(task["id"]))
        score = sum(1 for token in prompt_tokens if token in task_tokens)
        if score > best_score:
            best_task = task
            best_score = score
    return copy.deepcopy(best_task)


def _resolve_task_request(prompt: str, task_id: str | None = None) -> dict[str, Any]:
    task = _match_task_template(prompt, preferred_task_id=task_id)
    template_goal = task["goal"]
    effective_prompt = prompt or template_goal
    task["template_goal"] = template_goal
    task["goal"] = effective_prompt
    task["run_id"] = f"{task['id']}_{uuid.uuid4().hex[:8]}"
    return task


def _validate_agent_name(agent_name: str) -> str:
    if agent_name not in AVAILABLE_AGENT_IDS:
        raise ValueError(f"Unknown agent: {agent_name}")
    return agent_name


def _serialize_run_snapshot(run: dict[str, Any]) -> dict[str, Any]:
    turns = list(run["turns"])
    return {
        "id": run["id"],
        "status": run["status"],
        "stage": run["stage"],
        "status_message": run["status_message"],
        "prompt": run["prompt"],
        "agent": run["agent"],
        "task": dict(run["task"]),
        "turns": turns,
        "metrics": dict(run["metrics"]),
        "memory_sources": list(run["memory_sources"]),
        "response": run["response"],
        "error": run["error"],
        "current_action": run["current_action"],
        "latest_observation": run["latest_observation"],
        "current_turn": len(turns),
        "max_turns": MAX_AGENT_TURNS,
        "created_at": run["created_at"],
        "updated_at": run["updated_at"],
        "events": list(run["_events"]),
    }


def _publish_event(
    run: dict[str, Any],
    event_type: str,
    *,
    stage: str,
    message: str,
    turn: int | None = None,
    action: str | None = None,
    observation: str | None = None,
    metric: dict[str, Any] | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    with run["_condition"]:
        if event_type in {"submitted", "processing", "completed", "failed"}:
            run["status"] = event_type
        elif event_type == "step" and run["status"] not in FINAL_RUN_STATES:
            run["status"] = "processing"

        run["stage"] = stage
        run["status_message"] = message
        run["updated_at"] = time.time()

        if action is not None:
            run["current_action"] = action
        if observation is not None:
            run["latest_observation"] = observation
        if metric is not None:
            run["turns"].append(metric)
            run["metrics"] = _metrics_from_turns(run["turns"])
            run["memory_sources"] = sorted({
                turn.get("memory_source")
                for turn in run["turns"]
                if turn.get("memory_source") and turn.get("memory_source") != "none"
            })

        run["_seq"] += 1
        event = {
            "seq": run["_seq"],
            "type": event_type,
            "stage": stage,
            "message": message,
            "timestamp": run["updated_at"],
        }
        if turn is not None:
            event["turn"] = turn
        if action is not None:
            event["action"] = action
        if observation is not None:
            event["observation"] = observation
        if metric is not None:
            event["metric"] = metric
        if extra:
            event.update(extra)

        run["_events"].append(event)
        run["_condition"].notify_all()
        return event


def _get_run_or_404(run_id: str) -> dict[str, Any]:
    with RUNS_LOCK:
        _prune_runs_locked()
        run = RUNS.get(run_id)
    if run is None:
        abort(404, description=f"Run '{run_id}' was not found.")
    return run


def _execute_resolved_task(task: dict[str, Any], agent_name: str, event_callback=None):
    from run_benchmark import make_agent, run_task

    agent = make_agent(agent_name)
    return run_task(agent, task, verbose=False, event_callback=event_callback)


def _finalize_run(run: dict[str, Any], task: dict[str, Any], result) -> dict[str, Any]:
    with run["_condition"]:
        run["task"] = _serialize_task(task)
        run["turns"] = list(result.turns)
        run["metrics"] = {
            "total_turns": result.total_turns,
            "total_tokens": result.total_tokens_in + result.total_tokens_out,
            "syntactic_errors": result.syntactic_errors,
            "spatial_hallucinations": result.spatial_hallucinations,
            "cost_usd": result.total_cost_usd,
            "duration_s": result.duration_s,
        }
        run["memory_sources"] = sorted({
            turn.get("memory_source")
            for turn in run["turns"]
            if turn.get("memory_source") and turn.get("memory_source") != "none"
        })
        run["response"] = _build_response_text(task, result, run["agent"])
        run["error"] = result.failure_reason or ""
        if run["turns"]:
            run["current_action"] = run["turns"][-1]["action"]
            run["latest_observation"] = run["turns"][-1]["observation"]

    final_state = "completed" if result.success else "failed"
    final_message = (
        f"Run completed successfully in {result.total_turns} turns."
        if result.success
        else f"Run ended without success: {result.failure_reason or 'unknown failure'}"
    )
    return _publish_event(
        run,
        final_state,
        stage="run_finished" if result.success else "run_failed",
        message=final_message,
        extra={
            "success": result.success,
            "task": dict(run["task"]),
            "metrics": dict(run["metrics"]),
            "memory_sources": list(run["memory_sources"]),
            "response": run["response"],
            "error": run["error"],
            "current_action": run["current_action"],
            "latest_observation": run["latest_observation"],
        },
    )


def _run_worker(run_id: str):
    run = _get_run_or_404(run_id)
    task = copy.deepcopy(run["_task_template"])
    agent_name = run["agent"]

    def forward_runtime_event(runtime_event: dict[str, Any]):
        event_type = runtime_event.get("type", "processing")
        if event_type == "step":
            _publish_event(
                run,
                "step",
                stage=runtime_event.get("stage", "turn_completed"),
                message=runtime_event.get("message", "A turn completed."),
                turn=runtime_event.get("turn"),
                action=runtime_event.get("action"),
                observation=runtime_event.get("observation"),
                metric=runtime_event.get("metric"),
                extra={
                    "done": runtime_event.get("done", False),
                    "success": runtime_event.get("success", False),
                },
            )
            return

        _publish_event(
            run,
            "processing",
            stage=runtime_event.get("stage", "processing"),
            message=runtime_event.get("message", "Processing run update."),
            turn=runtime_event.get("turn"),
            action=runtime_event.get("action"),
            observation=runtime_event.get("observation"),
        )

    try:
        _publish_event(
            run,
            "processing",
            stage="initializing_agent",
            message=f"Initializing the {agent_name} agent.",
        )
        result = _execute_resolved_task(task, agent_name, event_callback=forward_runtime_event)
        _finalize_run(run, task, result)
    except Exception as exc:  # pragma: no cover - surfaced in UI
        with run["_condition"]:
            run["error"] = str(exc)
            run["response"] = ""
        _publish_event(
            run,
            "failed",
            stage="run_failed",
            message=f"Run failed: {exc}",
            extra={
                "success": False,
                "task": dict(run["task"]),
                "metrics": dict(run["metrics"]),
                "memory_sources": list(run["memory_sources"]),
                "response": run["response"],
                "error": run["error"],
                "current_action": run["current_action"],
                "latest_observation": run["latest_observation"],
            },
        )


def _build_sync_result(task: dict[str, Any], result, agent_name: str) -> dict[str, Any]:
    return {
        "success": result.success,
        "status": "completed" if result.success else "failed",
        "agent": agent_name,
        "task": _serialize_task(task),
        "turns": result.turns,
        "metrics": {
            "total_turns": result.total_turns,
            "total_tokens": result.total_tokens_in + result.total_tokens_out,
            "syntactic_errors": result.syntactic_errors,
            "spatial_hallucinations": result.spatial_hallucinations,
            "cost_usd": result.total_cost_usd,
            "duration_s": result.duration_s,
        },
        "memory_sources": sorted({
            turn.get("memory_source")
            for turn in result.turns
            if turn.get("memory_source") and turn.get("memory_source") != "none"
        }),
        "response": _build_response_text(task, result, agent_name),
        "error": result.failure_reason,
    }


@app.route("/", methods=["GET"])
def index():
    """Serve the frontend dashboard."""
    return send_from_directory(FRONTEND_DIR, "dashboard.html")


@app.route("/api/results", methods=["GET"])
def get_results():
    """Return all benchmark result files."""
    os.makedirs(LOGS_DIR, exist_ok=True)
    files = sorted(glob.glob(os.path.join(LOGS_DIR, "*.json")), reverse=True)
    results = []
    for path in files[:20]:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
            data["filename"] = os.path.basename(path)
            results.append(data)
    return jsonify(results)


@app.route("/api/tasks", methods=["GET"])
def get_available_tasks():
    """Return available task templates."""
    return jsonify([
        {
            "id": task["id"],
            "type": task["type"],
            "goal": task["goal"],
            "num_steps": len(task["solution_steps"]),
        }
        for task in TASK_TEMPLATES
    ])


@app.route("/api/agents", methods=["GET"])
def get_available_agents():
    """Return frontend-selectable agent options."""
    return jsonify(AVAILABLE_AGENTS)


@app.route("/api/run_task", methods=["POST"])
def run_single_task():
    """Run a task synchronously and return the final result payload."""
    data = request.get_json(silent=True) or {}
    try:
        agent_name = _validate_agent_name(data.get("agent", "baseline"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    task_id = data.get("task_id")
    prompt = (data.get("prompt") or "").strip()

    task = _resolve_task_request(prompt, task_id=task_id)
    try:
        result = _execute_resolved_task(task, agent_name)
        return jsonify(_build_sync_result(task, result, agent_name))
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@app.route("/api/runs", methods=["POST"])
def create_run():
    """Create a live run session and start processing it in the background."""
    data = request.get_json(silent=True) or {}
    try:
        agent_name = _validate_agent_name(data.get("agent", "baseline"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    task_id = data.get("task_id")
    prompt = (data.get("prompt") or "").strip()

    if not prompt and not task_id:
        return jsonify({"error": "A prompt or task_id is required."}), 400

    task = _resolve_task_request(prompt, task_id=task_id)
    run_id = uuid.uuid4().hex
    now = time.time()
    run = {
        "id": run_id,
        "status": "idle",
        "stage": "idle",
        "status_message": "Waiting to start.",
        "prompt": task["goal"],
        "agent": agent_name,
        "task": _serialize_task(task),
        "turns": [],
        "metrics": _metrics_from_turns([]),
        "memory_sources": [],
        "response": "",
        "error": "",
        "current_action": "",
        "latest_observation": "",
        "created_at": now,
        "updated_at": now,
        "_events": [],
        "_seq": 0,
        "_condition": threading.Condition(),
        "_task_template": task,
    }

    with RUNS_LOCK:
        _prune_runs_locked(now)
        RUNS[run_id] = run

    event = _publish_event(
        run,
        "submitted",
        stage="submitted",
        message="Prompt received. Matching workflow and preparing the agent.",
    )
    snapshot = _serialize_run_snapshot(run)
    worker = threading.Thread(target=_run_worker, args=(run_id,), daemon=True)
    worker.start()
    return jsonify({"run": snapshot, "event": event}), 202


@app.route("/api/runs/<run_id>", methods=["GET"])
def get_run(run_id: str):
    """Return the latest snapshot for a live run."""
    run = _get_run_or_404(run_id)
    with run["_condition"]:
        return jsonify(_serialize_run_snapshot(run))


@app.route("/api/runs/<run_id>/events", methods=["GET"])
def stream_run_events(run_id: str):
    """Stream run updates over Server-Sent Events."""
    run = _get_run_or_404(run_id)

    def generate():
        next_index = 0
        while True:
            pending_events: list[dict[str, Any]] = []
            with run["_condition"]:
                if next_index >= len(run["_events"]) and run["status"] not in FINAL_RUN_STATES:
                    run["_condition"].wait(timeout=10)
                if next_index < len(run["_events"]):
                    pending_events = list(run["_events"][next_index:])
                    next_index = len(run["_events"])
                current_status = run["status"]

            if not pending_events:
                if current_status in FINAL_RUN_STATES:
                    break
                yield ": keepalive\n\n"
                continue

            for event in pending_events:
                payload = json.dumps({"event": event})
                yield f"id: {event['seq']}\nevent: run_update\ndata: {payload}\n\n"

        payload = json.dumps({"event": {"type": "stream_closed"}})
        yield f"event: run_update\ndata: {payload}\n\n"

    return Response(
        stream_with_context(generate()),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


if __name__ == "__main__":
    os.makedirs(LOGS_DIR, exist_ok=True)
    print(f"[TriMem] Frontend server starting on port {FRONTEND_PORT}...", flush=True)
    print(f"[TriMem] Open http://localhost:{FRONTEND_PORT}", flush=True)
    app.run(host="0.0.0.0", port=FRONTEND_PORT, debug=True, threaded=True)
