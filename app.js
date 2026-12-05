// StandupLink front-end, plain JS, no framework.
// Token model (mirrors the API):
//   - The browser that created a board holds its manageToken in localStorage
//     ("sl.manage.<id>") and is treated as the board CREATOR.
//   - Every browser gets one per-browser poster token ("sl.poster"). Entries
//     posted from this browser are remembered locally ("sl.myentries.<id>")
//     and only those entries get a Delete button, which the server also
//     enforces by checking the poster token.
//   - All user text is rendered with textContent, never innerHTML.

const $ = (sel) => document.querySelector(sel);

function randomToken(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function posterToken() {
  let t = localStorage.getItem("sl.poster");
  if (!t) {
    t = randomToken();
    localStorage.setItem("sl.poster", t);
  }
  return t;
}

function manageTokenFor(id) {
  return localStorage.getItem("sl.manage." + id);
}

function myEntries(id) {
  try {
    return JSON.parse(localStorage.getItem("sl.myentries." + id) || "[]");
  } catch {
    return [];
  }
}

function setMyEntries(id, arr) {
  localStorage.setItem("sl.myentries." + id, JSON.stringify(arr));
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- create view ----------

async function onCreateSubmit(ev) {
  ev.preventDefault();
  const err = $("#createError");
  err.textContent = "";
  const btn = ev.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const data = await api("/api/boards", {
      method: "POST",
      body: JSON.stringify({
        title: $("#fTitle").value.trim(),
        creatorName: $("#fCreator").value.trim(),
      }),
    });
    localStorage.setItem("sl.manage." + data.id, data.manageToken);
    window.location.search = "?b=" + encodeURIComponent(data.id);
  } catch (e) {
    err.textContent = e.message;
    btn.disabled = false;
  }
}

// ---------- board view ----------

let currentBoard = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fieldBlock(label, text) {
  const wrap = el("div", "field");
  wrap.appendChild(el("div", "field-label", label));
  wrap.appendChild(el("div", "field-text", text));
  return wrap;
}

function renderBoard(doc) {
  currentBoard = doc;
  const id = doc.id;
  const isCreator = Boolean(manageTokenFor(id));
  const mine = myEntries(id);

  $("#boardTitle").textContent = doc.title;
  $("#boardCreator").textContent = doc.creatorName;
  $("#shareLink").value = `${window.location.origin}${window.location.pathname}?b=${encodeURIComponent(id)}`;
  $("#creatorHint").hidden = !isCreator;
  $("#visitorHint").hidden = isCreator;

  // Reconcile my local record: drop entries the server no longer has.
  const present = new Set(doc.entries.map((e) => e.id));
  const reconciled = mine.filter((entryId) => present.has(entryId));
  if (reconciled.length !== mine.length) setMyEntries(id, reconciled);

  $("#emptyNote").hidden = doc.entries.length > 0;

  const list = $("#entriesList");
  list.textContent = "";

  for (const entry of doc.entries) {
    const li = el("li", "entry");

    const head = el("div", "entry-head");
    head.appendChild(el("span", "entry-name", entry.name));
    head.appendChild(el("span", "entry-date", entry.date));
    li.appendChild(head);

    li.appendChild(fieldBlock("Yesterday", entry.yesterday));
    li.appendChild(fieldBlock("Today", entry.today));
    if (entry.blockers) li.appendChild(fieldBlock("Blockers", entry.blockers));

    if (reconciled.includes(entry.id)) {
      const actions = el("div", "entry-actions");
      const btn = el("button", "btn btn-ghost btn-small", "Delete my entry");
      btn.addEventListener("click", () => deleteEntry(id, entry.id, btn));
      actions.appendChild(btn);
      li.appendChild(actions);
    }

    list.appendChild(li);
  }
}

async function onPostSubmit(ev) {
  ev.preventDefault();
  const err = $("#postError");
  err.textContent = "";
  const id = currentBoard.id;
  const btn = ev.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const before = new Set(currentBoard.entries.map((e) => e.id));
    const doc = await api(`/api/boards/${encodeURIComponent(id)}/entries`, {
      method: "POST",
      body: JSON.stringify({
        name: $("#pName").value.trim(),
        yesterday: $("#pYesterday").value.trim(),
        today: $("#pToday").value.trim(),
        blockers: $("#pBlockers").value.trim(),
        posterToken: posterToken(),
      }),
    });
    // The entry I just posted is the one that was not there before.
    const added = doc.entries.find((e) => !before.has(e.id));
    if (added) {
      const mine = myEntries(id);
      mine.push(added.id);
      setMyEntries(id, mine);
    }
    $("#pYesterday").value = "";
    $("#pToday").value = "";
    $("#pBlockers").value = "";
    renderBoard(doc);
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

async function deleteEntry(boardId, entryId, btn) {
  const err = $("#boardError");
  err.textContent = "";
  btn.disabled = true;
  try {
    const doc = await api(`/api/boards/${encodeURIComponent(boardId)}/delete-entry`, {
      method: "POST",
      body: JSON.stringify({ entryId, posterToken: posterToken() }),
    });
    const mine = myEntries(boardId);
    const i = mine.indexOf(entryId);
    if (i >= 0) mine.splice(i, 1);
    setMyEntries(boardId, mine);
    renderBoard(doc);
  } catch (e) {
    err.textContent = e.message;
    btn.disabled = false;
    loadBoard(boardId).catch(() => {});
  }
}

async function loadBoard(id) {
  const doc = await api(`/api/boards/${encodeURIComponent(id)}`);
  $("#boardView").hidden = false;
  renderBoard(doc);
}

// ---------- boot ----------

function init() {
  const params = new URLSearchParams(window.location.search);
  const boardId = params.get("b");

  $("#createForm").addEventListener("submit", onCreateSubmit);
  $("#postForm").addEventListener("submit", onPostSubmit);
  $("#copyBtn").addEventListener("click", async () => {
    const input = $("#shareLink");
    input.select();
    try {
      await navigator.clipboard.writeText(input.value);
      $("#copyBtn").textContent = "Copied!";
      setTimeout(() => ($("#copyBtn").textContent = "Copy"), 1600);
    } catch {
      document.execCommand("copy");
    }
  });

  if (boardId) {
    loadBoard(boardId).catch(() => {
      $("#notFoundView").hidden = false;
    });
  } else {
    $("#createView").hidden = false;
  }
}

init();
