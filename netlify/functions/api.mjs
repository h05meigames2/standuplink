// StandupLink API, Netlify Function (v2 format).
// Storage: Netlify Blobs, store "standuplink", one JSON doc per board id:
//   { id, title, creatorName, manageToken, entries: [...] }
// Each entry: { id, name, yesterday, today, blockers, date, createdAt, posterToken }
//
// Rules enforced here:
//   - GET responses NEVER include manageToken or posterToken.
//   - Only the browser that posted an entry can delete it (posterToken match).
//   - The server stamps each entry with the current date; clients cannot set it.
//   - A board holds at most 200 entries.
//
// Test seam: the blob-store factory is indirected through `storeFactory`;
// tests call __setStoreFactory() to inject an in-memory store, and the pure
// helpers (publicView / applyDelete / cleanEntry) are exported.

let storeFactory = async (name) => {
  const { getStore } = await import("@netlify/blobs");
  return getStore(name);
};

export function __setStoreFactory(fn) {
  storeFactory = fn;
}

const STORE_NAME = "standuplink";
const MAX_ENTRIES = 200;
const LIMITS = { title: 80, creatorName: 40, name: 40, field: 300, token: 80 };

// ---------- helpers ----------

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomBoardId() {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const buf = new Uint8Array(10);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => alphabet[b % 36]).join("");
}

// Extract the /api/... path regardless of whether the request reached the
// function via the /api/* redirect (/.netlify/functions/api/...) or directly.
function apiPath(pathname) {
  const i = pathname.indexOf("/api");
  return i >= 0 ? pathname.slice(i) : pathname;
}

function cleanStr(v, max) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s.length === 0 || s.length > max) return null;
  return s;
}

function cleanOptStr(v, max) {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s.length > max ? null : s;
}

function validToken(v) {
  return typeof v === "string" && v.length >= 8 && v.length <= LIMITS.token;
}

async function readJson(req) {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

// ---------- pure logic (unit-testable) ----------

// The ONLY shape ever sent to clients: no manageToken, no posterToken.
// Entries come back newest first.
export function publicView(doc) {
  return {
    id: doc.id,
    title: doc.title,
    creatorName: doc.creatorName,
    entries: [...doc.entries]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((e) => ({
        id: e.id,
        name: e.name,
        yesterday: e.yesterday,
        today: e.today,
        blockers: e.blockers,
        date: e.date,
      })),
  };
}

// Validate + clean a standup entry body. Returns null on any violation.
export function cleanEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = cleanStr(raw.name, LIMITS.name);
  const yesterday = cleanStr(raw.yesterday, LIMITS.field);
  const today = cleanStr(raw.today, LIMITS.field);
  const blockers = cleanOptStr(raw.blockers, LIMITS.field);
  if (name === null || yesterday === null || today === null || blockers === null) return null;
  return { name, yesterday, today, blockers };
}

// Delete transition: only the poster may delete their own entry.
export function applyDelete(doc, entryId, posterToken) {
  const idx = doc.entries.findIndex((e) => e.id === entryId);
  if (idx < 0) return { status: 404, error: "Entry not found" };
  if (doc.entries[idx].posterToken !== posterToken) {
    return { status: 403, error: "You can only delete your own entries" };
  }
  doc.entries.splice(idx, 1);
  return { status: 200 };
}

// ---------- handlers ----------

async function createBoard(store, body) {
  if (!body || typeof body !== "object") return json({ error: "Invalid JSON body" }, 400);
  const title = cleanStr(body.title, LIMITS.title);
  const creatorName = cleanStr(body.creatorName, LIMITS.creatorName);
  if (title === null) return json({ error: "Title is required (max 80 chars)" }, 400);
  if (creatorName === null) return json({ error: "Your name is required (max 40 chars)" }, 400);

  // Allocate a fresh id (retry on the unlikely collision).
  let id = randomBoardId();
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await store.get(id, { type: "json" });
    if (!existing) break;
    id = randomBoardId();
  }

  const doc = { id, title, creatorName, manageToken: randomHex(24), entries: [] };
  await store.setJSON(id, doc);
  return json({ id, manageToken: doc.manageToken });
}

async function getBoard(store, id) {
  const doc = await store.get(id, { type: "json" });
  if (!doc) return json({ error: "Board not found" }, 404);
  return json(publicView(doc));
}

async function addEntry(store, id, body) {
  if (!body || typeof body !== "object") return json({ error: "Invalid JSON body" }, 400);
  if (!validToken(body.posterToken)) return json({ error: "Missing poster token" }, 400);
  const doc = await store.get(id, { type: "json" });
  if (!doc) return json({ error: "Board not found" }, 404);
  if (doc.entries.length >= MAX_ENTRIES) {
    return json({ error: `This board already holds the maximum of ${MAX_ENTRIES} entries` }, 400);
  }
  const entry = cleanEntry(body);
  if (entry === null) {
    return json({ error: "Name (max 40 chars), Yesterday and Today (max 300 chars each) are required; Blockers is optional (max 300 chars)" }, 400);
  }
  const now = new Date();
  doc.entries.push({
    id: randomHex(6),
    ...entry,
    date: now.toISOString().slice(0, 10),
    createdAt: now.getTime(),
    posterToken: body.posterToken,
  });
  await store.setJSON(id, doc);
  return json(publicView(doc));
}

async function deleteEntry(store, id, body) {
  if (!body || typeof body !== "object") return json({ error: "Invalid JSON body" }, 400);
  if (!validToken(body.posterToken)) return json({ error: "Missing poster token" }, 400);
  if (typeof body.entryId !== "string" || body.entryId.length === 0) {
    return json({ error: "Missing entryId" }, 400);
  }
  const doc = await store.get(id, { type: "json" });
  if (!doc) return json({ error: "Board not found" }, 404);
  const result = applyDelete(doc, body.entryId, body.posterToken);
  if (result.error) return json({ error: result.error }, result.status);
  await store.setJSON(id, doc);
  return json(publicView(doc));
}

export function makeHandler() {
  return async (req) => {
    try {
      const url = new URL(req.url);
      const segments = apiPath(url.pathname).split("/").filter(Boolean); // ["api","boards",...]
      const store = await storeFactory(STORE_NAME);

      if (segments[0] !== "api" || segments[1] !== "boards") {
        return json({ error: "Not found" }, 404);
      }

      // /api/boards
      if (segments.length === 2) {
        if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
        return createBoard(store, await readJson(req));
      }

      const id = segments[2];

      // /api/boards/<id>
      if (segments.length === 3) {
        if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
        return getBoard(store, id);
      }

      // /api/boards/<id>/<action>
      if (segments.length === 4 && req.method === "POST") {
        const body = await readJson(req);
        if (segments[3] === "entries") return addEntry(store, id, body);
        if (segments[3] === "delete-entry") return deleteEntry(store, id, body);
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      console.error("standuplink api error:", err);
      return json({ error: "Server error" }, 500);
    }
  };
}

export default makeHandler();
