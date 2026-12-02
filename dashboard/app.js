const byId = (id) => document.getElementById(id);
const activeStates = new Set(["starting", "running", "pausing", "stopping"]);
const terminalStatuses = { starting: "Starting", running: "Training", pausing: "Saving", stopping: "Saving",
  completed: "Completed", paused: "Paused", stopped: "Stopped", failed: "Failed" };
const sources = { ppo: "PPO", "game-import": "Imported from PolyTrack", "trainer-import": "Imported from trainer" };
const form = byId("train-form");
const importStatus = byId("import-status");
let state;
let pending = false;
let importPending = false;
const snapshots = new Map();

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function trackName(id) {
  return state.tracks.find((track) => track.id === id)?.label ?? id;
}

function elapsed(seconds) {
  const minutes = Math.floor(seconds / 60), remainder = Math.floor(seconds % 60);
  return `${minutes}m ${String(remainder).padStart(2, "0")}s`;
}

function display(id, key, build) {
  if (snapshots.get(id) === key) return;
  const target = byId(id);
  const focused = target.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  snapshots.set(id, key);
  target.replaceChildren(build());
  if (focused) Array.from(target.querySelectorAll("[data-key]")).find((item) => item.dataset.key === focused)?.focus();
}

function action(label, path, disabled = false) {
  const button = node("button", label);
  button.type = "button";
  button.disabled = disabled;
  button.dataset.key = path;
  button.addEventListener("click", () => change(path, {}));
  return button;
}

function replayLink(record) {
  const link = node("a", "Watch replay");
  link.dataset.key = record.id;
  link.href = `${state.viewerOrigin}/?recording=${record.id}`;
  link.target = "_blank";
  link.rel = "noopener";
  return link;
}

function statusRows(entries) {
  const list = node("dl", undefined, "session-data");
  for (const [label, value] of entries) {
    const item = node("div");
    item.append(node("dt", label), node("dd", value));
    list.append(item);
  }
  return list;
}

function runActions(run, current) {
  const actions = node("div", undefined, "actions");
  const endpoint = `/api/runs/${run.id}`;
  const replay = state.replays.find((item) => item.job === run.id);
  if (current) {
    actions.append(action("Pause", endpoint + "/pause", pending || !["starting", "running"].includes(run.state)));
    actions.append(action("Stop and save", endpoint + "/stop", pending || !["starting", "running"].includes(run.state)));
  } else if (["paused", "stopped", "failed"].includes(run.state) && run.checkpoint && run.elapsed < run.seconds) {
    actions.append(action("Resume", endpoint + "/resume", pending || state.runs.some((item) => activeStates.has(item.state))));
  }
  if (replay) actions.append(replayLink(replay));
  if (state.replayErrors[run.id]) actions.append(action("Retry replay validation", endpoint + "/replay", pending));
  return actions;
}

function render() {
  if (!state) return;
  const current = state.runs.find((run) => activeStates.has(run.state));
  const track = byId("track");
  if (!track.options.length) {
    for (const item of state.tracks) track.add(new Option(item.label, item.id));
  }
  track.disabled = !state.ready;
  byId("setup").hidden = state.ready;
  byId("start").disabled = !state.ready || !!current || pending;
  byId("start-hint").hidden = !current;
  for (const selector of ["#trainer-form button", "#scan-form button", "#game-form button"])
    document.querySelector(selector).disabled = !state.ready || importPending;

  display("active-run", JSON.stringify([current, state.replays, state.replayErrors, pending, state.recovering]), () => {
    if (!current) return node("p", "No active session.", "muted");
    const fragment = document.createDocumentFragment();
    const status = state.recovering ? "Checking previous session" : terminalStatuses[current.state];
    fragment.append(node("p", `${trackName(current.track)} · ${status}`, "session-title"));
    fragment.append(statusRows([
      ["Active time", `${elapsed(current.elapsed)} / ${elapsed(current.seconds)}`],
      ["PPO updates", current.updates.toLocaleString()], ["Decisions", current.decisions.toLocaleString()],
      ["Workers", current.workers],
    ]));
    fragment.append(runActions(current, true));
    return fragment;
  });

  const history = state.runs.filter((run) => !activeStates.has(run.state));
  display("history", JSON.stringify([history, !!current, state.replays, state.replayErrors, pending]), () => {
    if (!history.length) return node("p", "Your saved sessions will appear here.", "muted");
    const list = node("ul", undefined, "history-list");
    for (const run of history) {
      const row = node("li");
      const info = node("div");
      info.append(node("strong", `${trackName(run.track)} · ${terminalStatuses[run.state]}`));
      info.append(node("span", `${new Date(run.created).toLocaleString()} · ${run.updates.toLocaleString()} PPO updates · ${elapsed(run.elapsed)}`, "muted"));
      if (run.error) info.append(node("p", run.error, "session-error"));
      if (state.replayErrors[run.id]) info.append(node("p", "Replay validation failed. " + state.replayErrors[run.id], "session-error"));
      row.append(info, runActions(run, false));
      list.append(row);
    }
    return list;
  });

  display("library", JSON.stringify(state.replays), () => {
    if (!state.replays.length) return node("p", "PPO recordings and replays you import will appear here.", "muted");
    const list = node("ul", undefined, "history-list");
    for (const recording of state.replays) {
      const row = node("li");
      const info = node("div");
      info.append(node("strong", trackName(recording.track)));
      const finish = recording.completed ? `${(recording.finish_ticks / 1000).toFixed(3)} s` : "Unfinished";
      info.append(node("span", `${sources[recording.source]} · ${finish}`, "muted"));
      row.append(info, replayLink(recording));
      list.append(row);
    }
    return list;
  });
}

async function api(path, data) {
  const response = await fetch(path, data === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json", "X-PPO-Token": state.token },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}

async function refresh() {
  state = await api("/api/state");
  render();
}

function showError(text) {
  const message = byId("message");
  message.textContent = text;
  message.hidden = !text;
}

async function change(path, payload) {
  if (pending) return;
  pending = true;
  showError("");
  render();
  try {
    await api(path, payload);
    await refresh();
  } catch (error) {
    showError(error.message);
  } finally {
    pending = false;
    render();
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const [seed] = crypto.getRandomValues(new Uint32Array(1));
  void change("/api/runs", {
    algorithm: "ppo", request: crypto.randomUUID(), track: byId("track").value,
    seconds: byId("duration").valueAsNumber * 60, seed, workers: byId("workers").valueAsNumber,
  });
});

async function importing(event, operation) {
  event.preventDefault();
  if (importPending) return;
  importPending = true;
  importStatus.textContent = "Checking replay data…";
  render();
  try {
    importStatus.textContent = await operation();
    await refresh();
  } catch (error) {
    importStatus.textContent = error.message;
  } finally {
    importPending = false;
    render();
  }
}

byId("trainer-form").addEventListener("submit", (event) => importing(event, async () => {
  const file = byId("trainer-file").files[0];
  if (file.size > 5_000_000) throw Error("Choose a recording under 5 MB.");
  const record = JSON.parse(await file.text());
  await api("/api/replays/trainer", record);
  byId("trainer-form").reset();
  return "Recording imported.";
}));

byId("scan-form").addEventListener("submit", (event) => importing(event, async () => {
  byId("game-form").hidden = true;
  const candidates = await api("/api/replays/scan", { directory: byId("game-folder").value.trim() });
  const choices = byId("game-record");
  choices.replaceChildren();
  for (const candidate of candidates)
    choices.add(new Option(`${trackName(candidate.track)} · ${(candidate.finish_ticks / 1000).toFixed(3)} s`, candidate.key));
  byId("game-form").hidden = !choices.length;
  return choices.length ? "Choose a recording to import." : "No compatible official track saves found.";
}));

byId("game-form").addEventListener("submit", (event) => importing(event, async () => {
  await api("/api/replays/game", { key: byId("game-record").value });
  return "Game recording imported.";
}));

async function poll() {
  try {
    if (!pending && !importPending) await refresh();
  } catch {
    showError("Connection lost. Keep the dashboard service open.");
  } finally {
    setTimeout(poll, 1_200);
  }
}

await poll();
