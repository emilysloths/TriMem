const API_BASE = window.location.origin;
const FINAL_RUN_STATES = new Set(["completed", "failed"]);
const MISSION_SETTLED_DELAY_MS = 1200;

const FALLBACK_TASKS = [
  { id: "audit_vendor_invoice", type: "audit", goal: "Review a vendor invoice and upload it to the compliance dashboard.", num_steps: 6 },
  { id: "revoke_stale_token", type: "security", goal: "Identify a stale user token and revoke it via the admin portal.", num_steps: 4 },
  { id: "verify_soc2", type: "compliance", goal: "Retrieve a vendor SOC2 report and upload it to the audit tracker.", num_steps: 5 }
];

const FALLBACK_AGENTS = [
  { id: "baseline", label: "Baseline Agent" },
  { id: "rag", label: "RAG Agent" },
  { id: "visual_bus", label: "Visual Bus Agent" }
];

const state = {
  apiLive: false,
  tasks: [],
  agents: [],
  selectedBackendAgent: "baseline",
  prompt: "",
  selectedTaskId: null,
  run: null,
  events: [],
  eventSeqs: new Set(),
  selectedAgentId: "executor",
  bottomTab: "inspector",
  stream: null,
  poller: null,
  isSubmitting: false,
  missionSettled: false,
  missionSettledTimer: null,
  computerPaneOverride: null
};

const els = {
  promptForm: document.getElementById("prompt-form"),
  promptInput: document.getElementById("prompt-input"),
  agentSelect: document.getElementById("agent-select"),
  workspacePromptForm: document.getElementById("workspace-prompt-form"),
  workspacePromptInput: document.getElementById("workspace-prompt-input"),
  workspaceAgentSelect: document.getElementById("workspace-agent-select"),
  tokenPill: document.getElementById("token-pill"),
  workspaceTokenPill: document.getElementById("workspace-token-pill"),
  suggestions: document.getElementById("suggestions"),
  apiPill: document.getElementById("api-pill"),
  phasePill: document.getElementById("phase-pill"),
  consolePhasePill: document.getElementById("console-phase-pill"),
  computerPaneToggle: document.getElementById("computer-pane-toggle"),
  conversationTitle: document.getElementById("conversation-title"),
  summaryAgent: document.getElementById("summary-agent"),
  summaryTurns: document.getElementById("summary-turns"),
  summaryStatus: document.getElementById("summary-status"),
  summaryTokens: document.getElementById("summary-tokens"),
  swarmTitle: document.getElementById("swarm-title"),
  swarmStatusLabel: document.getElementById("swarm-status-label"),
  stageTabDetail: document.getElementById("stage-tab-detail"),
  stageTabPhase: document.getElementById("stage-tab-phase"),
  missionCountPill: document.getElementById("mission-count-pill"),
  conversationFeed: document.getElementById("conversation-feed"),
  screenPanel: document.getElementById("screen-panel"),
  agentDock: document.getElementById("agent-dock"),
  taskBoard: document.getElementById("task-board"),
  timelineList: document.getElementById("timeline-list"),
  detailsPanel: document.getElementById("details-panel"),
  diagnosticsTabs: document.getElementById("diagnostics-tabs"),
  diagnosticsContextPill: document.getElementById("diagnostics-context-pill"),
  timelineView: document.getElementById("timeline-view"),
  detailsView: document.getElementById("details-view")
};

function defaultMetrics() {
  return {
    total_turns: 0,
    total_tokens: 0,
    syntactic_errors: 0,
    spatial_hallucinations: 0,
    cost_usd: 0,
    duration_s: 0
  };
}

function metricsFromTurns(turns) {
  return (turns || []).reduce((acc, turn) => {
    acc.total_turns += 1;
    acc.total_tokens += (turn.tokens_in || 0) + (turn.tokens_out || 0);
    if (turn.syntactic_error) acc.syntactic_errors += 1;
    if (turn.spatial_hallucination) acc.spatial_hallucinations += 1;
    return acc;
  }, defaultMetrics());
}

function memorySourcesFromTurns(turns) {
  return [...new Set((turns || [])
    .map(turn => turn.memory_source)
    .filter(source => source && source !== "none"))];
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function titleCase(text) {
  return String(text || "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, char => char.toUpperCase());
}

function truncate(text, length = 160) {
  const value = String(text || "").trim();
  if (!value || value.length <= length) return value;
  return `${value.slice(0, length - 3)}...`;
}

function normalizePrompt(text) {
  return String(text || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function availableTasks() {
  return state.tasks.length ? state.tasks : FALLBACK_TASKS;
}

function resolveTaskSelection(prompt) {
  const normalizedPrompt = normalizePrompt(prompt);
  if (!normalizedPrompt) return null;
  const matchedTask = availableTasks().find(task => normalizePrompt(task.goal) === normalizedPrompt);
  return matchedTask ? matchedTask.id : null;
}

function memoryLabel(memory) {
  if (!memory || memory === "none") return "Text Context";
  if (memory === "rag") return "RAG Memory";
  if (memory === "visual_bus") return "Visual Bus";
  return titleCase(memory);
}

function backendAgentLabel(id) {
  const match = state.agents.find(agent => agent.id === id);
  return match ? match.label : titleCase(id || "baseline");
}

function syncAgentSelectors(value, source = "") {
  if (source !== "landing" && els.agentSelect && els.agentSelect.value !== value) {
    els.agentSelect.value = value;
  }
  if (source !== "workspace" && els.workspaceAgentSelect && els.workspaceAgentSelect.value !== value) {
    els.workspaceAgentSelect.value = value;
  }
}

function updateSelectedBackendAgent(value, source = "") {
  if (!value) return;
  state.selectedBackendAgent = value;
  syncAgentSelectors(value, source);
}

function renderAgentSelectors() {
  const agents = state.agents.length ? state.agents : FALLBACK_AGENTS;
  if (!state.selectedBackendAgent || !agents.some(agent => agent.id === state.selectedBackendAgent)) {
    state.selectedBackendAgent = (agents.find(agent => agent.id === "baseline") || agents[0] || { id: "baseline" }).id;
  }

  const options = agents.map(agent => `
    <option value="${agent.id}">${escapeHtml(agent.label)}</option>
  `).join("");

  if (els.agentSelect) {
    els.agentSelect.innerHTML = options;
    els.agentSelect.value = state.selectedBackendAgent;
  }
  if (els.workspaceAgentSelect) {
    els.workspaceAgentSelect.innerHTML = options;
    els.workspaceAgentSelect.value = state.selectedBackendAgent;
  }
}

function statusLabel(status) {
  return {
    idle: "Idle",
    submitted: "Queued",
    processing: "Executing",
    completed: "Completed",
    failed: "Failed"
  }[status] || titleCase(status || "idle");
}

function stageLabel(stage) {
  const labels = {
    submitted: "Prompt Received",
    initializing_agent: "Initializing Agent",
    environment_ready: "Environment Ready",
    agent_thinking: "Agent Thinking",
    turn_completed: "Turn Completed",
    run_finished: "Run Completed",
    run_failed: "Run Failed",
    submission_failed: "Submission Failed"
  };
  return labels[stage] || titleCase(stage || "System Update");
}

function formatDuration(seconds) {
  if (!seconds) return "-";
  return `${Number(seconds).toFixed(1)}s`;
}

function setApiStatus(live) {
  state.apiLive = live;
  els.apiPill.textContent = live ? "API live" : "API offline";
}

function setTokenText(text) {
  els.tokenPill.textContent = text;
  els.workspaceTokenPill.textContent = text;
}

function syncPromptInputs(value, source = "") {
  if (source !== "landing" && els.promptInput.value !== value) {
    els.promptInput.value = value;
  }
  if (source !== "workspace" && els.workspacePromptInput.value !== value) {
    els.workspacePromptInput.value = value;
  }
}

function updatePromptState(value, source = "") {
  state.prompt = value;
  syncPromptInputs(value, source);
  state.selectedTaskId = resolveTaskSelection(value);
  renderSuggestions();
  updateTokenPill();
}

function clearMissionSettledTimer() {
  if (state.missionSettledTimer) {
    window.clearTimeout(state.missionSettledTimer);
    state.missionSettledTimer = null;
  }
}

function setMissionSettled(active) {
  if (state.missionSettled === active) return;
  state.missionSettled = active;
  document.body.classList.toggle("mission-settled", active);
}

function isComputerPaneCollapsed() {
  return state.computerPaneOverride ?? state.missionSettled;
}

function applyComputerPaneState() {
  const collapsed = Boolean(state.run) && isComputerPaneCollapsed();
  const manualExpanded = Boolean(state.run) && state.missionSettled && state.computerPaneOverride === false;

  document.body.classList.toggle("computer-collapsed", collapsed);
  document.body.classList.toggle("computer-expanded", manualExpanded);

  if (!els.computerPaneToggle) return;

  els.computerPaneToggle.textContent = collapsed ? "Expand" : "Minimize";
  els.computerPaneToggle.setAttribute("aria-pressed", collapsed ? "true" : "false");
  els.computerPaneToggle.setAttribute(
    "title",
    collapsed ? "Expand TriMem's Computer" : "Minimize TriMem's Computer"
  );
}

function syncMissionSettledState() {
  const shouldSettle = Boolean(state.run && FINAL_RUN_STATES.has(state.run.status));

  if (!shouldSettle) {
    clearMissionSettledTimer();
    setMissionSettled(false);
    return;
  }

  if (state.missionSettled || state.missionSettledTimer) {
    return;
  }

  state.missionSettledTimer = window.setTimeout(() => {
    state.missionSettledTimer = null;
    if (state.run && FINAL_RUN_STATES.has(state.run.status)) {
      setMissionSettled(true);
      applyComputerPaneState();
    }
  }, MISSION_SETTLED_DELAY_MS);
}

function closeLiveConnections() {
  if (state.stream) {
    state.stream.close();
    state.stream = null;
  }
  if (state.poller) {
    window.clearInterval(state.poller);
    state.poller = null;
  }
}

function resetEventLog() {
  state.events = [];
  state.eventSeqs = new Set();
}

function appendEvent(event) {
  if (!event || event.type === "stream_closed") return;
  const key = event.seq ?? `${event.type}:${event.stage ?? ""}:${event.turn ?? ""}:${event.timestamp ?? ""}`;
  if (state.eventSeqs.has(key)) return;
  state.eventSeqs.add(key);
  state.events.push(event);
}

function mergeEventHistory(events) {
  (events || []).forEach(appendEvent);
}

function applyRunEvent(event) {
  if (!event || !state.run || event.type === "stream_closed") return;

  if (event.type === "submitted" || event.type === "processing") {
    state.run.status = event.type === "submitted" ? "submitted" : "processing";
    state.run.stage = event.stage || state.run.stage;
    state.run.status_message = event.message || state.run.status_message;
    if (event.observation) {
      state.run.latest_observation = event.observation;
    }
    return;
  }

  if (event.type === "step") {
    const metric = event.metric || {};
    state.run.status = "processing";
    state.run.stage = event.stage || "turn_completed";
    state.run.status_message = event.message || state.run.status_message;
    if (event.action) {
      state.run.current_action = event.action;
    }
    if (event.observation) {
      state.run.latest_observation = event.observation;
    }
    if (metric && metric.turn != null && !state.run.turns.some(turn => turn.turn === metric.turn)) {
      state.run.turns.push(metric);
      state.run.metrics = metricsFromTurns(state.run.turns);
      state.run.memory_sources = memorySourcesFromTurns(state.run.turns);
      state.run.current_turn = state.run.turns.length;
    }
    return;
  }

  if (event.type === "completed" || event.type === "failed") {
    state.run.status = event.type;
    state.run.stage = event.stage || state.run.stage;
    state.run.status_message = event.message || state.run.status_message;
    if (event.task) state.run.task = event.task;
    if (event.metrics) state.run.metrics = event.metrics;
    if (event.memory_sources) state.run.memory_sources = event.memory_sources;
    if (event.response !== undefined) state.run.response = event.response;
    if (event.error !== undefined) state.run.error = event.error;
    if (event.current_action !== undefined) state.run.current_action = event.current_action;
    if (event.latest_observation !== undefined) state.run.latest_observation = event.latest_observation;
    return;
  }
}

async function safeFetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `Request failed with status ${response.status}`);
  }
  return payload;
}

function buildFallbackOrchestration(run) {
  const turns = run.turns || [];
  const primaryMemory = run.memory_sources.includes("visual_bus")
    ? "visual_bus"
    : run.memory_sources.includes("rag")
      ? "rag"
      : "none";
  const phaseLabel = FINAL_RUN_STATES.has(run.status)
    ? (run.status === "completed" ? "Review" : "Recovery")
    : turns.length
      ? "Execution"
      : "Staging";

  const agents = [
    {
      id: "router",
      index: "01",
      name: "Router",
      role: "Workflow Control",
      focus: "Maps the operator prompt to a supported task template.",
      status: run.status === "idle" ? "waiting" : "complete",
      task: `Lock workflow route: ${run.task.type}`,
      memory: "none",
      stats: [
        { label: "Workflow", value: titleCase(run.task.type) },
        { label: "Template", value: truncate(run.task.template_goal, 48) }
      ],
      subtasks: [
        { label: "Capture operator prompt", status: run.status === "idle" ? "pending" : "complete" },
        { label: "Select task template", status: run.status === "idle" ? "pending" : "complete" }
      ]
    },
    {
      id: "executor",
      index: "02",
      name: backendAgentLabel(run.agent),
      role: "Runtime Loop",
      focus: "Runs the single-agent execution loop inside the benchmark environment.",
      status: FINAL_RUN_STATES.has(run.status) ? (run.status === "completed" ? "complete" : "failed") : "running",
      task: run.prompt,
      memory: primaryMemory,
      stats: [
        { label: "Turns", value: `${run.metrics.total_turns || 0}/${run.max_turns || 60}` },
        { label: "Command", value: truncate(run.current_action || "Standing by", 52) }
      ],
      subtasks: turns.length
        ? turns.slice(-6).map(turn => ({
            label: `Turn ${turn.turn + 1}: ${truncate(turn.action, 80)}`,
            status: turn.success ? "complete" : "failed"
          }))
        : [{ label: "Await the first environment turn", status: run.status === "submitted" ? "running" : "pending" }]
    },
    {
      id: "memory",
      index: "03",
      name: "Memory Bus",
      role: "Context Tracking",
      focus: "Tracks whether retrieval or visual context is used during execution.",
      status: run.memory_sources.length || turns.length ? "running" : "waiting",
      task: "Trace memory signals",
      memory: primaryMemory,
      stats: [
        { label: "Sources", value: run.memory_sources.length ? run.memory_sources.map(memoryLabel).join(", ") : "Internal only" }
      ],
      subtasks: [
        { label: "Watch step metadata for memory usage", status: turns.length ? "running" : "pending" }
      ]
    },
    {
      id: "verifier",
      index: "04",
      name: "Verifier",
      role: "Outcome Review",
      focus: "Reviews completion status, final metrics, and operator response packaging.",
      status: run.status === "completed" ? "complete" : run.status === "failed" ? "failed" : "waiting",
      task: "Validate run outcome",
      memory: "none",
      stats: [
        { label: "Duration", value: formatDuration(run.metrics.duration_s) },
        { label: "Tokens", value: String(run.metrics.total_tokens || 0) }
      ],
      subtasks: [
        { label: "Wait for a terminal run state", status: FINAL_RUN_STATES.has(run.status) ? "complete" : "pending" }
      ]
    }
  ];

  return {
    phase: phaseLabel.toLowerCase(),
    phase_label: phaseLabel,
    selected_agent_id: "executor",
    console: {
      title: "Mission Control",
      subtitle: run.status_message || "Processing backend run...",
      command: run.current_action || "Awaiting command dispatch",
      signal: truncate(run.latest_observation || "No environment signal yet.", 160),
      status: FINAL_RUN_STATES.has(run.status) ? (run.status === "completed" ? "complete" : "failed") : "running"
    },
    agents,
    tasks: [
      {
        id: "mission-route",
        index: "01",
        title: "Lock workflow route",
        owner: "Router",
        owner_id: "router",
        status: agents[0].status,
        detail: run.task.template_goal,
        progress: titleCase(run.task.type)
      },
      {
        id: "mission-execute",
        index: "02",
        title: "Drive environment execution",
        owner: agents[1].name,
        owner_id: "executor",
        status: agents[1].status,
        detail: truncate(run.current_action || run.prompt, 120),
        progress: `${run.metrics.total_turns || 0} turns`
      }
    ],
    activity: state.events.map((event, index) => ({
      id: `fallback-${index}`,
      status: event.type === "failed" ? "failed" : event.type === "completed" ? "complete" : "running",
      title: event.type === "step" ? `Turn ${(event.turn ?? 0) + 1}` : stageLabel(event.stage || event.type),
      copy: truncate(event.message || event.observation || "Runtime update received.", 180),
      agent_id: event.agent_id || null
    })),
    timeline: []
  };
}

function buildLocalRun(prompt, status, message) {
  return {
    id: "local",
    status,
    stage: status,
    status_message: message,
    prompt: prompt || "Custom prompt",
    agent: state.selectedBackendAgent || "baseline",
    task: {
      id: "custom",
      type: "custom",
      goal: prompt || "Custom prompt",
      template_goal: "No matching backend task was available.",
      num_steps: 0
    },
    turns: [],
    metrics: defaultMetrics(),
    memory_sources: [],
    response: status === "failed" ? "The frontend could not start a backend run." : "",
    error: status === "failed" ? message : "",
    current_action: "",
    latest_observation: "",
    current_turn: 0,
    max_turns: 60,
    created_at: Date.now() / 1000,
    updated_at: Date.now() / 1000
  };
}

function getOrchestration(run) {
  if (!run) return null;
  return buildFallbackOrchestration(run);
}

function updateTokenPill() {
  if (state.isSubmitting) {
    setTokenText("Submitting prompt...");
    return;
  }
  if (state.run && !FINAL_RUN_STATES.has(state.run.status)) {
    setTokenText(truncate(state.run.status_message || "Processing backend run...", 56));
    return;
  }
  if (state.selectedTaskId) {
    const task = state.tasks.find(item => item.id === state.selectedTaskId);
    if (task) {
      setTokenText(`${task.type.toUpperCase()} workflow selected`);
      return;
    }
  }
  setTokenText(state.apiLive ? "Ready for orchestration" : "Waiting for backend");
}

function renderSuggestions() {
  const tasks = availableTasks();
  els.suggestions.innerHTML = tasks.slice(0, 3).map(task => `
    <button class="suggestion-btn ${task.id === state.selectedTaskId ? "active" : ""}" type="button" data-task-id="${task.id}">${escapeHtml(task.goal)}</button>
  `).join("");

  els.suggestions.querySelectorAll(".suggestion-btn").forEach(button => {
    button.addEventListener("click", () => {
      const task = tasks.find(item => item.id === button.dataset.taskId);
      if (!task) return;
      state.selectedTaskId = task.id;
      updatePromptState(task.goal);
      els.promptInput.focus();
      els.promptInput.setSelectionRange(els.promptInput.value.length, els.promptInput.value.length);
    });
  });
}

async function loadBootstrapData() {
  try {
    const [tasks, agents] = await Promise.all([
      safeFetchJson(`${API_BASE}/api/tasks`),
      safeFetchJson(`${API_BASE}/api/agents`)
    ]);
    state.tasks = tasks.length ? tasks : FALLBACK_TASKS;
    state.agents = agents.length ? agents : FALLBACK_AGENTS;
    setApiStatus(true);
  } catch (error) {
    state.tasks = FALLBACK_TASKS;
    state.agents = FALLBACK_AGENTS;
    setApiStatus(false);
  }

  renderAgentSelectors();
  renderSuggestions();
  renderDashboard();
}

function startPolling(runId) {
  if (state.poller) return;
  state.poller = window.setInterval(async () => {
    try {
      const snapshot = await safeFetchJson(`${API_BASE}/api/runs/${runId}`);
      mergeEventHistory(snapshot.events);
      state.run = snapshot;
      setApiStatus(true);
      renderDashboard();
      if (FINAL_RUN_STATES.has(state.run.status)) {
        closeLiveConnections();
      }
    } catch (error) {
      if (state.run && state.run.id === runId) {
        state.run.status_message = `Connection issue: ${error.message}`;
        renderDashboard();
      }
    }
  }, 1500);
}

function startEventStream(runId) {
  if (typeof window.EventSource === "undefined") {
    startPolling(runId);
    return;
  }

  const stream = new EventSource(`${API_BASE}/api/runs/${runId}/events`);
  state.stream = stream;

  stream.addEventListener("run_update", event => {
    const payload = JSON.parse(event.data);
    if (payload.event) {
      appendEvent(payload.event);
      applyRunEvent(payload.event);
    }
    setApiStatus(true);
    renderDashboard();
    if (state.run && FINAL_RUN_STATES.has(state.run.status)) {
      closeLiveConnections();
    }
  });

  stream.onerror = () => {
    if (state.stream === stream) {
      stream.close();
      state.stream = null;
    }
    if (state.run && state.run.id === runId && !FINAL_RUN_STATES.has(state.run.status)) {
      startPolling(runId);
    }
  };
}

function buildFeedCards() {
  if (!state.run) {
    return [
      {
        kind: "system",
        title: "Mission Control Ready",
        label: "standby",
        body: "Submit a prompt to initialize the workflow controller, runtime loop, memory bus, and verification layer."
      },
      {
        kind: "assistant",
        title: "Current Backend",
        label: "single-agent",
        body: "The backend still runs one real agent loop today, but the interface now treats it like an operator-controlled mission with explicit modules and a live queue."
      }
    ];
  }

  const run = state.run;
  const cards = [
    {
      kind: "user",
      title: "Operator Prompt",
      label: "submitted",
      body: run.prompt
    }
  ];

  state.events.forEach(event => {
    if (event.type === "submitted") {
      cards.push({ kind: "system", title: stageLabel(event.stage), label: "queued", body: event.message });
      return;
    }
    if (event.type === "processing") {
      if (!["initializing_agent", "environment_ready"].includes(event.stage)) return;
      cards.push({
        kind: "system",
        title: stageLabel(event.stage),
        label: statusLabel(run.status),
        body: event.message,
        meta: event.observation ? truncate(event.observation, 180) : ""
      });
      return;
    }
    if (event.type === "step") {
      const metric = event.metric || {};
      cards.push({
        kind: "progress",
        title: `Turn ${(event.turn ?? 0) + 1}`,
        label: metric.success ? "step ok" : "step issue",
        body: event.observation || "The environment returned an update.",
        code: event.action || metric.action || "",
        meta: `Memory: ${memoryLabel(metric.memory_source)} | Latency: ${Math.round(metric.latency_ms || 0)}ms | Tokens: ${(metric.tokens_in || 0) + (metric.tokens_out || 0)}`
      });
      return;
    }
    if (event.type === "completed") {
      cards.push({
        kind: "assistant",
        title: "Mission Complete",
        label: "final response",
        body: run.response || event.message,
        meta: `Turns: ${run.metrics.total_turns} | Duration: ${formatDuration(run.metrics.duration_s)}`
      });
      return;
    }
    if (event.type === "failed") {
      cards.push({
        kind: "error",
        title: stageLabel(event.stage),
        label: "failure",
        body: run.error || event.message || "The backend run failed.",
        meta: run.latest_observation ? truncate(run.latest_observation, 180) : ""
      });
    }
  });

  return cards;
}

function renderFeed() {
  const cards = buildFeedCards();
  els.conversationFeed.innerHTML = cards.map((card, index) => `
    <article class="feed-card ${card.kind}" style="animation-delay:${index * 45}ms">
      <div class="feed-top">
        <div class="feed-title">${escapeHtml(card.title)}</div>
        <div class="feed-label">${escapeHtml(card.label)}</div>
      </div>
      <div class="feed-body">${escapeHtml(card.body)}</div>
      ${card.code ? `<code class="feed-code">${escapeHtml(card.code)}</code>` : ""}
      ${card.meta ? `<div class="feed-meta">${escapeHtml(card.meta)}</div>` : ""}
    </article>
  `).join("");
  els.conversationFeed.scrollTop = els.conversationFeed.scrollHeight;
}

function getSelectedAgent(orchestration) {
  const agents = orchestration.agents || [];
  if (!agents.length) return null;
  const explicit = agents.find(agent => agent.id === state.selectedAgentId);
  if (explicit) return explicit;
  state.selectedAgentId = orchestration.selected_agent_id || agents[0].id;
  return agents.find(agent => agent.id === state.selectedAgentId) || agents[0];
}

function renderStage(run, orchestration) {
  const selected = getSelectedAgent(orchestration);
  els.stageTabDetail.textContent = selected ? selected.name : "No module selected";
  els.stageTabPhase.textContent = orchestration.phase_label || "Standby";

  if (!selected) {
    els.screenPanel.innerHTML = `
      <div class="screen-placeholder">
        <strong>No module selected</strong>
        <p>Mission Control will populate this surface once operator modules come online.</p>
      </div>
    `;
    return null;
  }

  const consoleState = orchestration.console || {};
  els.screenPanel.innerHTML = `
    <div class="surface-screen">
      <div class="surface-status-row">
        <div class="surface-chip ${escapeHtml(selected.status)}">${escapeHtml(selected.status)}</div>
        <div class="surface-chip">${escapeHtml(orchestration.phase_label || "Standby")}</div>
        <div class="surface-chip">${escapeHtml(selected.role)}</div>
      </div>
      <div class="surface-hero">
        <div class="surface-hero-copy">
          <small>Selected Module</small>
          <h3>${escapeHtml(selected.name)}</h3>
          <p>${escapeHtml(selected.focus || "No module brief available.")}</p>
        </div>
        <div class="surface-signal">
          <small>Live Command</small>
          <strong>${escapeHtml(consoleState.command || "Awaiting command dispatch")}</strong>
          <span>${escapeHtml(consoleState.signal || run.status_message || "No environment signal yet.")}</span>
        </div>
      </div>
      <div class="surface-columns">
        <section class="surface-panel">
          <div class="surface-panel-label">Operational Checklist</div>
          <div class="task-checklist">
            ${(selected.subtasks || []).map(item => `
              <div class="check-item ${item.status}">
                <div class="check-mark">${item.status === "complete" ? "OK" : item.status === "running" ? "~" : item.status === "failed" ? "!" : ""}</div>
                <div>${escapeHtml(item.label)}</div>
              </div>
            `).join("")}
          </div>
        </section>
        <section class="surface-panel">
          <div class="surface-panel-label">Module Telemetry</div>
          <div class="surface-stats">
            ${(selected.stats || []).map(item => `
              <div class="surface-stat">
                <span>${escapeHtml(item.label)}</span>
                <strong>${escapeHtml(item.value)}</strong>
              </div>
            `).join("")}
          </div>
        </section>
      </div>
    </div>
  `;
  return selected;
}

function renderDock(orchestration) {
  els.agentDock.innerHTML = (orchestration.agents || []).map(agent => `
    <button class="dock-agent ${agent.id === state.selectedAgentId ? "active" : ""}" data-agent-id="${agent.id}" type="button">
      <div class="dock-agent-top">
        <span class="dock-index">${escapeHtml(agent.index)}</span>
        <span class="dock-status ${escapeHtml(agent.status)}"></span>
      </div>
      <div class="dock-name">${escapeHtml(agent.name)}</div>
      <div class="dock-role">${escapeHtml(agent.role)}</div>
    </button>
  `).join("");

  els.agentDock.querySelectorAll(".dock-agent").forEach(button => {
    button.addEventListener("click", () => {
      state.selectedAgentId = button.dataset.agentId;
      renderDashboard();
    });
  });
}

function renderTaskBoard(orchestration) {
  const tasks = orchestration.tasks || [];
  els.missionCountPill.textContent = `${tasks.length} task${tasks.length === 1 ? "" : "s"}`;

  if (!tasks.length) {
    els.taskBoard.innerHTML = `
      <div class="empty-state compact">
        <strong>No queue items yet</strong>
        <p>The mission queue will populate as soon as the backend accepts a prompt.</p>
      </div>
    `;
    return;
  }

  els.taskBoard.innerHTML = tasks.map(task => `
    <button class="task-card ${task.status} ${task.owner_id === state.selectedAgentId ? "active" : ""}" type="button" data-agent-id="${task.owner_id}">
      <div class="task-card-top">
        <span class="task-index">${escapeHtml(task.index)}</span>
        <span class="task-owner">${escapeHtml(task.owner)}</span>
      </div>
      <strong>${escapeHtml(task.title)}</strong>
      <p>${escapeHtml(task.detail)}</p>
      <div class="task-card-bottom">
        <span>${escapeHtml(task.progress || "")}</span>
        <span>${escapeHtml(task.status)}</span>
      </div>
    </button>
  `).join("");

  els.taskBoard.querySelectorAll(".task-card").forEach(button => {
    button.addEventListener("click", () => {
      state.selectedAgentId = button.dataset.agentId;
      renderDashboard();
    });
  });
}

function renderTimeline(orchestration) {
  const items = (orchestration.activity || orchestration.timeline || []).slice(-10);
  if (!items.length) {
    els.timelineList.innerHTML = `
      <div class="empty-state compact">
        <strong>No activity yet</strong>
        <p>Mission Control will stream run activity here once execution begins.</p>
      </div>
    `;
    return;
  }

  els.timelineList.innerHTML = items.map(item => `
    <div class="timeline-row">
      <div class="timeline-node ${escapeHtml(item.status)}"></div>
      <div class="timeline-text">
        <strong>${escapeHtml(item.title)}</strong>
        <span>${escapeHtml(item.copy)}</span>
      </div>
    </div>
  `).join("");
}

function renderDetails(run, selected) {
  if (!selected) {
    els.detailsPanel.innerHTML = `
      <div class="empty-state compact">
        <strong>No module selected</strong>
        <p>Select an operator module to inspect its live tasking and telemetry.</p>
      </div>
    `;
    return;
  }

  els.detailsPanel.innerHTML = `
    <div class="details-title">${escapeHtml(selected.name)}</div>
    <div class="details-copy">${escapeHtml(selected.focus)}</div>
    <div class="detail-row"><span>Status</span><span>${escapeHtml(selected.status)}</span></div>
    <div class="detail-row"><span>Assigned Task</span><span>${escapeHtml(selected.task)}</span></div>
    <div class="detail-row"><span>Primary Memory</span><span>${escapeHtml(memoryLabel(selected.memory))}</span></div>
    <div class="detail-row"><span>Current Action</span><span>${escapeHtml(run.current_action || "Waiting for the next action")}</span></div>
    <div class="detail-row"><span>Latest Observation</span><span>${escapeHtml(truncate(run.latest_observation || run.status_message || "No environment output yet.", 120))}</span></div>
    <div class="detail-row"><span>Duration</span><span>${escapeHtml(formatDuration(run.metrics.duration_s))}</span></div>
    <div class="detail-grid">
      ${(selected.stats || []).map(item => `
        <div class="detail-metric">
          <span>${escapeHtml(item.label)}</span>
          <strong>${escapeHtml(item.value)}</strong>
        </div>
      `).join("")}
    </div>
  `;
}

function renderDiagnostics(orchestration, selected) {
  const activeTab = state.bottomTab === "activity" ? "activity" : "inspector";
  const activityCount = (orchestration?.activity || orchestration?.timeline || []).length;

  els.timelineView.hidden = activeTab !== "activity";
  els.detailsView.hidden = activeTab !== "inspector";
  els.timelineView.classList.toggle("is-active", activeTab === "activity");
  els.detailsView.classList.toggle("is-active", activeTab === "inspector");

  if (els.diagnosticsContextPill) {
    els.diagnosticsContextPill.textContent = activeTab === "activity"
      ? `${activityCount} event${activityCount === 1 ? "" : "s"}`
      : (selected ? selected.name : "No module");
  }

  if (els.diagnosticsTabs) {
    els.diagnosticsTabs.querySelectorAll(".diagnostic-tab").forEach(button => {
      button.classList.toggle("active", button.dataset.diagnosticTab === activeTab);
    });
  }
}

function renderIdleWorkspace() {
  state.computerPaneOverride = null;
  setMissionSettled(false);
  clearMissionSettledTimer();
  applyComputerPaneState();
  document.body.classList.remove("mode-active");
  els.conversationTitle.textContent = "Awaiting Prompt";
  els.phasePill.textContent = "Idle";
  els.consolePhasePill.textContent = "Idle";
  els.summaryAgent.textContent = "-";
  els.summaryTurns.textContent = "0";
  els.summaryStatus.textContent = "Idle";
  els.summaryTokens.textContent = "0";
  els.swarmTitle.textContent = "Mission control standing by...";
  els.swarmStatusLabel.textContent = "Idle";
  els.stageTabDetail.textContent = "No module selected";
  els.stageTabPhase.textContent = "Standby";
  renderFeed();
  els.screenPanel.innerHTML = `
    <div class="screen-placeholder">
      <strong>Mission Control will appear here</strong>
      <p>Submit a prompt to initialize the workflow controller, live mission queue, and runtime telemetry surface.</p>
    </div>
  `;
  els.agentDock.innerHTML = "";
  renderTaskBoard({ tasks: [] });
  renderTimeline({ activity: [] });
  renderDetails(null, null);
  renderDiagnostics({ activity: [] }, null);
}

function renderActiveWorkspace() {
  const run = state.run;
  const orchestration = getOrchestration(run);
  document.body.classList.add("mode-active");
  els.conversationTitle.textContent = truncate(run.prompt, 96);
  els.phasePill.textContent = orchestration.phase_label || "Live";
  els.consolePhasePill.textContent = orchestration.phase_label || "Live";
  els.summaryAgent.textContent = backendAgentLabel(run.agent);
  els.summaryTurns.textContent = String(run.metrics.total_turns || 0);
  els.summaryStatus.textContent = statusLabel(run.status);
  els.summaryTokens.textContent = (run.metrics.total_tokens || 0).toLocaleString();
  els.swarmTitle.textContent = orchestration.console?.subtitle || run.status_message || run.prompt;
  els.swarmStatusLabel.textContent = statusLabel(run.status);
  renderFeed();
  renderTaskBoard(orchestration);
  const selected = renderStage(run, orchestration);
  renderDock(orchestration);
  renderTimeline(orchestration);
  renderDetails(run, selected);
  renderDiagnostics(orchestration, selected);
}

function renderDashboard() {
  updateTokenPill();
  syncMissionSettledState();
  applyComputerPaneState();
  syncPromptInputs(state.prompt || "", "");
  if (!state.run) {
    renderIdleWorkspace();
    return;
  }
  renderActiveWorkspace();
}

async function submitPrompt(prompt) {
  const cleanPrompt = prompt.trim();
  if (!cleanPrompt || state.isSubmitting) return;
  const matchedTaskId = resolveTaskSelection(cleanPrompt);

  state.computerPaneOverride = null;
  clearMissionSettledTimer();
  setMissionSettled(false);
  closeLiveConnections();
  resetEventLog();
  state.isSubmitting = true;
  state.selectedAgentId = "executor";
  state.selectedTaskId = matchedTaskId;
  updatePromptState(cleanPrompt);
  state.run = buildLocalRun(cleanPrompt, "submitted", "Submitting prompt to the backend.");
  renderDashboard();

  try {
    const payload = await safeFetchJson(`${API_BASE}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: cleanPrompt,
        agent: state.selectedBackendAgent,
        task_id: matchedTaskId
      })
    });
    mergeEventHistory(payload.run?.events);
    if (payload.event) {
      appendEvent(payload.event);
    }
    state.run = payload.run;
    state.selectedAgentId = "executor";
    setApiStatus(true);
    startEventStream(payload.run.id);
  } catch (error) {
    state.run = buildLocalRun(cleanPrompt, "failed", error.message);
    appendEvent({
      seq: `local-${Date.now()}`,
      type: "failed",
      stage: "submission_failed",
      message: error.message,
      timestamp: Date.now() / 1000
    });
    setApiStatus(false);
  } finally {
    state.isSubmitting = false;
    renderDashboard();
  }
}

function onPromptSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const input = form.querySelector("textarea");
  submitPrompt(input ? input.value : "");
}

function bindPromptInput(input, source) {
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      input.form.requestSubmit();
    }
  });
  input.addEventListener("input", () => {
    updatePromptState(input.value, source);
  });
}

els.promptForm.addEventListener("submit", onPromptSubmit);
els.workspacePromptForm.addEventListener("submit", onPromptSubmit);
bindPromptInput(els.promptInput, "landing");
bindPromptInput(els.workspacePromptInput, "workspace");

if (els.agentSelect) {
  els.agentSelect.addEventListener("change", event => {
    updateSelectedBackendAgent(event.target.value, "landing");
  });
}

if (els.workspaceAgentSelect) {
  els.workspaceAgentSelect.addEventListener("change", event => {
    updateSelectedBackendAgent(event.target.value, "workspace");
  });
}

if (els.computerPaneToggle) {
  els.computerPaneToggle.addEventListener("click", () => {
    const collapsed = isComputerPaneCollapsed();
    state.computerPaneOverride = !collapsed;
    applyComputerPaneState();
  });
}

if (els.diagnosticsTabs) {
  els.diagnosticsTabs.querySelectorAll(".diagnostic-tab").forEach(button => {
    button.addEventListener("click", () => {
      state.bottomTab = button.dataset.diagnosticTab === "activity" ? "activity" : "inspector";
      renderDashboard();
    });
  });
}

window.addEventListener("beforeunload", closeLiveConnections);
loadBootstrapData();
