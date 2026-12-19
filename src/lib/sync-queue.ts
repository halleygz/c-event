export type SyncScope = { userId: string; orgId: string };

const actions = {
  "seller/sales": "Sell ticket",
  "seller/voids": "Void ticket",
  "booth/check-ins": "Check in ticket",
  "booth/complete": "Complete play",
  "booth/claims": "Issue prize claim",
  "prize-desk/payouts": "Pay prize claim",
  "kitchen/transitions": "Advance kitchen order",
} as const;

export type SyncPath = keyof typeof actions;
export type ServerCause = { status: number; code: string; message: string; details?: Record<string, unknown> };
export type SyncIntent = {
  key: string; path: SyncPath; at: number; summary: string;
};
export type PendingIntent = SyncIntent & {
  state: "pending"; body: string; tries: number; nextAt: number; retryAfter: number;
};
export type SyncConflict = SyncIntent & { state: "conflict"; cause: ServerCause };
export type SyncEntry = PendingIntent | SyncConflict;

export const ACCOUNT_CHANGE_KEY = "carnival:account-change:v1";
export const RUNNER_LOCK = "carnival:operational-sync:runner:v1";
const MAX_QUEUE = 100;

// Auth-changing UI broadcasts only invalidation, never identity/credentials.
export function notifySyncAccountChange() {
  try { localStorage.setItem(ACCOUNT_CHANGE_KEY, crypto.randomUUID()); } catch { /* Live checks still guard replay. */ }
  window.dispatchEvent(new Event(ACCOUNT_CHANGE_KEY));
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function allowedPath(path: unknown): path is SyncPath {
  return typeof path === "string" && Object.hasOwn(actions, path);
}

export function prepare(path: SyncPath, input: object, printedCode?: string): PendingIntent {
  if (!allowedPath(path)) throw new Error("Only station operations can be queued.");
  const body = JSON.stringify(input);
  const data: unknown = JSON.parse(body);
  if (!record(data)) throw new Error("Only JSON action objects can be queued.");
  const target = typeof data.code === "string" ? data.code : printedCode;
  const code = target && /^[A-Z0-9-]{1,24}$/.test(target) ? ` ${target}` : "";
  const label = path === "seller/sales" && data.mode === "next" ? "Sell next ticket from selected batch"
    : path === "kitchen/transitions" ? ({
      preparing: "Start preparing order", ready: "Mark order ready", delivered: "Record order delivery", cancelled: "Cancel order",
    } as Record<string, string>)[String(data.nextStatus)] ?? actions[path]
      : actions[path];
  return { state: "pending", key: crypto.randomUUID(), path, at: Date.now(), body,
    summary: `${label}${code}`, tries: 0, nextAt: 0, retryAfter: 0 };
}

export function queueKey({ userId, orgId }: SyncScope) {
  return `carnival:operational-sync:v1:${JSON.stringify([userId, orgId])}`;
}

function isEntry(value: unknown): value is SyncEntry {
  if (!record(value) || !allowedPath(value.path) || typeof value.key !== "string"
    || !/^[a-f0-9-]{36}$/.test(value.key) || typeof value.at !== "number" || typeof value.summary !== "string") return false;
  if (value.state === "conflict") return record(value.cause) && typeof value.cause.status === "number"
    && typeof value.cause.code === "string" && typeof value.cause.message === "string";
  return value.state === "pending" && typeof value.body === "string"
    && typeof value.tries === "number" && typeof value.nextAt === "number" && typeof value.retryAfter === "number";
}

const DATABASE = "carnival-operational-sync";
const STORE = "queues";
export const QUEUE_CHANGED = "carnival:operational-sync:changed:v1";
let database: Promise<IDBDatabase> | null = null;

function request<T>(req: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function open() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DATABASE, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); database = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("Sync storage is blocked by another tab."));
  }).catch((error: unknown) => {
    database = null;
    throw error;
  });
  return database;
}

function rowsOf(value: unknown): SyncEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isEntry)) throw new Error("Saved sync data could not be read safely.");
  return value;
}

export async function readQueue(key: string): Promise<SyncEntry[]> {
  const store = (await open()).transaction(STORE, "readonly").objectStore(STORE);
  return rowsOf(await request(store.get(key)));
}

// IndexedDB readwrite transactions on one store are serialized across tabs,
// unlike localStorage, whose cross-process updates are not ordered by locks.
// The edit must stay synchronous so the transaction cannot auto-commit early.
export async function editQueue<T>(key: string, edit: (rows: SyncEntry[]) => { result: T; changed?: true }): Promise<T> {
  const tx = (await open()).transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("Sync storage transaction aborted."));
  });
  let outcome: { result: T; changed?: true } | undefined;
  let failure: unknown;
  const get = store.get(key);
  get.onsuccess = () => {
    try {
      const rows = rowsOf(get.result);
      outcome = edit(rows);
      if (outcome.changed) {
        if (rows.length) store.put(rows, key);
        else store.delete(key);
      }
    } catch (error) {
      failure = error;
      tx.abort();
    }
  };
  await done.catch((error: unknown) => { throw failure ?? error; });
  if (!outcome) throw new Error("Sync storage transaction did not run.");
  if (outcome.changed) {
    try {
      const channel = new BroadcastChannel(QUEUE_CHANGED);
      channel.postMessage(null);
      channel.close();
    } catch { /* Other tabs also poll. */ }
  }
  return outcome.result;
}

export function enqueue(key: string, intent: PendingIntent) {
  return editQueue(key, (rows) => {
    // A rapid repeat from another tab joins the existing unresolved intent.
    const existing = rows.find((row) => row.state === "pending" && row.path === intent.path && row.body === intent.body);
    if (existing) return { result: { key: existing.key, first: false } };
    if (rows.length >= MAX_QUEUE) throw new Error("The local queue is full. Reconcile or sync existing actions first.");
    const first = rows.length === 0;
    rows.push(intent);
    return { result: { key: intent.key, first }, changed: true };
  });
}

// A terminal record keeps the operation, target summary, original key and
// server cause, not the now-unneeded buyer name or free-text void reason.
export function conflictEntry({ key, path, at, summary }: PendingIntent, cause: ServerCause): SyncConflict {
  return { key, path, at, summary, state: "conflict", cause };
}

export function confirmedEnvelope(value: unknown, intent: PendingIntent): value is { data: Record<string, unknown>; replayed: boolean } {
  if (!record(value) || typeof value.replayed !== "boolean" || !record(value.data)) return false;
  const data = value.data;
  const input: unknown = JSON.parse(intent.body);
  if (!record(input) || typeof data.code !== "string" || !data.code.trim() || typeof data.ticketId !== "string") return false;
  if (intent.path === "seller/sales") return data.status === "sold" && data.boothId === input.boothId
    && (input.mode === "exact" ? data.code === input.code : input.mode === "next" && data.batchId === input.batchId)
    && Number.isSafeInteger(data.cashAmountCents);
  if (intent.path === "seller/voids") return data.status === "voided" && data.code === input.code && Number.isSafeInteger(data.refundAmountCents);
  if (typeof data.actorName !== "string" || typeof data.at !== "string") return false;
  if (intent.path === "kitchen/transitions") return data.orderId === input.orderId
    && data.previousStatus === input.expectedStatus && data.status === input.nextStatus;
  if (data.code !== input.code) return false;
  if (intent.path === "prize-desk/payouts") return data.status === "redeemed" && typeof data.claimId === "string"
    && (input.batchId !== undefined
      ? data.rewardKind === "bonus" && typeof data.bonusTicketId === "string" && typeof data.bonusCode === "string" && !!data.bonusCode
      : data.rewardKind === "physical" || data.rewardKind === "food");
  if (data.boothId !== input.boothId) return false;
  if (intent.path === "booth/claims") return data.status === "redeemed" && typeof data.claimId === "string" && data.claimStatus === "pending";
  return data.status === "redeemed" || (intent.path === "booth/check-ins" && data.status === "in_use");
}
