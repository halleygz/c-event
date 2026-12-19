import {
  ACCOUNT_CHANGE_KEY, QUEUE_CHANGED, RUNNER_LOCK, conflictEntry, confirmedEnvelope, editQueue, enqueue, prepare, queueKey, readQueue, record,
  type PendingIntent, type ServerCause, type SyncConflict, type SyncPath, type SyncScope,
} from "./sync-queue";

type Connection = "checking" | "online" | "offline" | "unreachable" | "expired" | "scope" | "access";
export type SyncSnapshot = {
  connection: Connection; locked: boolean; unavailable: boolean; pending: string[]; conflicts: SyncConflict[];
};
export const initialSync: SyncSnapshot = { connection: "checking", locked: false, unavailable: false, pending: [], conflicts: [] };

type Confirmed = { phase: "confirmed"; data: unknown; replayed: boolean; fresh: boolean };
export type SyncResult =
  | Confirmed
  | { phase: "queued"; key: string; cause?: ServerCause }
  | { phase: "conflict"; cause: ServerCause }
  | { phase: "not-saved"; message: string }
  | { phase: "gone" };

type Direct = { key: string; generation: number; started: number };
type Attempt = Confirmed | { phase: "retry"; cause?: ServerCause; until?: number }
  | { phase: "paused"; reason: Connection } | { phase: "conflict"; cause: ServerCause };

const sessionErrors = new Set(["UNAUTHENTICATED", "NO_ACTIVE_ORGANIZATION", "ACTIVE_ORGANIZATION_CHANGED", "ACTIVE_OPERATOR_CHANGED"]);
const timeout = 15_000;
const idlePoll = 4_000;

function cause(status: number, body: unknown): ServerCause {
  if (record(body) && record(body.error) && typeof body.error.code === "string" && typeof body.error.message === "string") {
    return { status, code: body.error.code, message: body.error.message, ...(record(body.error.details) ? { details: body.error.details } : {}) };
  }
  return { status, code: `HTTP_${status}`, message: `The server rejected the request (HTTP ${status}). Check the current record before continuing.` };
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function requestOptions(): RequestInit {
  return { cache: "no-store", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(timeout) };
}

function retryAfter(response: Response) {
  const value = response.headers.get("Retry-After");
  if (value === null) return 0;
  const until = /^\d{1,8}$/.test(value) ? Date.now() + Number(value) * 1_000 : Date.parse(value);
  return Number.isFinite(until) ? Math.max(0, until) : 0;
}

/** One active controller per mounted, server-authorized workspace. All sending
 * still goes through one origin-wide Web Lock, including first attempts. */
export class SyncRunner {
  private readonly key: string;
  private active = false;
  private generation = 0;
  private lockScope = false;
  private reconnected = false;
  private connection: Connection = "checking";
  private timer: ReturnType<typeof setInterval> | undefined;
  private channel: BroadcastChannel | null = null;
  private published = 0;
  private latest: Promise<void> = Promise.resolve();
  private supervisor: Promise<Connection> | null = null;

  constructor(private readonly scope: SyncScope, private readonly publish: (state: SyncSnapshot) => void) {
    this.key = queueKey(scope);
  }

  start() {
    this.active = true;
    window.addEventListener("online", this.online);
    window.addEventListener("offline", this.offline);
    window.addEventListener("focus", this.wake);
    window.addEventListener("pagehide", this.pagehide);
    window.addEventListener("pageshow", this.wake);
    document.addEventListener("visibilitychange", this.visibility);
    window.addEventListener("storage", this.storage);
    window.addEventListener(ACCOUNT_CHANGE_KEY, this.invalidate);
    try {
      this.channel = new BroadcastChannel(QUEUE_CHANGED);
      this.channel.onmessage = () => this.update();
    } catch { /* The idle poll still refreshes counts. */ }
    this.timer = setInterval(this.wake, idlePoll);
    this.wake();
  }

  stop() {
    this.active = false;
    this.generation++;
    clearInterval(this.timer);
    window.removeEventListener("online", this.online);
    window.removeEventListener("offline", this.offline);
    window.removeEventListener("focus", this.wake);
    window.removeEventListener("pagehide", this.pagehide);
    window.removeEventListener("pageshow", this.wake);
    document.removeEventListener("visibilitychange", this.visibility);
    window.removeEventListener("storage", this.storage);
    window.removeEventListener(ACCOUNT_CHANGE_KEY, this.invalidate);
    this.channel?.close();
    this.channel = null;
  }

  private storage = (event: StorageEvent) => {
    if (event.key === ACCOUNT_CHANGE_KEY) this.invalidate();
  };
  private pagehide = () => { this.generation++; };
  private visibility = () => {
    if (document.visibilityState !== "visible") this.generation++;
    else this.wake();
  };
  // Transport backoff is moot once the browser reports a new connection;
  // a server Retry-After still applies.
  private online = () => {
    this.reconnected = true;
    this.wake();
  };
  private offline = () => {
    this.generation++;
    this.connection = "offline";
    this.update();
  };
  private invalidate = () => {
    this.generation++;
    this.lockScope = true;
    this.connection = "checking";
    this.update();
    this.wake();
  };

  /** Resolves after a snapshot at least as new as this call is published. */
  private update(): Promise<void> {
    if (!this.active) return Promise.resolve();
    const ticket = ++this.published;
    const connection = this.connection;
    const locked = this.lockScope;
    // Never look up another operator/event's queue. If the mounted scope is
    // known stale, suppress its records until it is verified again.
    const read = locked ? Promise.resolve(null) : readQueue(this.key);
    const done = read.then((rows) => ({ rows, unavailable: !navigator.locks || typeof indexedDB === "undefined" }),
      () => ({ rows: null, unavailable: true })).then(({ rows, unavailable }) => {
      if (!this.active || ticket !== this.published) return;
      const pending: string[] = [];
      const conflicts: SyncConflict[] = [];
      for (const row of rows ?? []) {
        if (row.state === "pending") pending.push(row.key);
        else conflicts.push(row);
      }
      this.publish({ connection, locked, unavailable, pending, conflicts });
    }).then(() => ticket === this.published ? undefined : this.latest);
    this.latest = done;
    return done;
  }

  private pause(reason: Connection) {
    this.generation++;
    this.connection = reason;
    this.lockScope = true;
    this.update();
  }

  private async probe(): Promise<Connection> {
    if (!navigator.onLine) return "offline";
    try {
      const response = await fetch("/api/sync/context", requestOptions());
      const value = await json(response);
      if (response.status === 401) return "expired";
      if (response.status === 403) return cause(response.status, value).code === "NO_ACTIVE_ORGANIZATION" ? "scope" : "access";
      if (!response.ok || !record(value) || !record(value.data)) return "unreachable";
      return value.data.orgId === this.scope.orgId && value.data.userId === this.scope.userId ? "online" : "scope";
    } catch {
      return navigator.onLine ? "unreachable" : "offline";
    }
  }

  private verifyScope() {
    if (this.supervisor) return this.supervisor;
    const generation = this.generation;
    this.supervisor = this.probe().then((status) => {
      if (!this.active || generation !== this.generation) return "checking";
      if (status === "scope" || status === "expired" || status === "access") this.pause(status);
      else {
        if (status === "online") this.lockScope = false;
        this.connection = status;
        this.update();
      }
      return status;
    }).finally(() => { this.supervisor = null; });
    return this.supervisor;
  }

  private wake = () => {
    if (!this.active) return;
    void this.verifyScope().then(async (status) => {
      this.update();
      if (status === "online" && (await readQueue(this.key))[0]?.state === "pending") return this.run();
    }).catch(() => this.update());
  };

  async submit(path: SyncPath, input: object, verify: (data: unknown) => boolean, printedCode?: string): Promise<SyncResult> {
    if (!this.active || this.lockScope) return { phase: "not-saved", message: "Open this station under the correct operator and event before saving a new action." };
    if (!navigator.locks || typeof indexedDB === "undefined") {
      return { phase: "not-saved", message: "Use a browser with Web Locks and IndexedDB to safely save or send actions." };
    }
    const generation = this.generation;
    const started = performance.now();
    const eligible = navigator.onLine && document.visibilityState === "visible";
    let stored: { key: string; first: boolean };
    try {
      stored = await enqueue(this.key, prepare(path, input, printedCode));
    } catch {
      await this.update();
      return { phase: "not-saved", message: "The action could not be saved locally. Check browser storage and resolve any existing queue before trying again. Nothing was sent for this action." };
    }
    await this.update();
    const direct = stored.first && eligible ? { key: stored.key, generation, started } : undefined;
    // A known offline tab does not fetch. Opening the station before going
    // offline is enough to save work; reconnection always verifies identity.
    if (!navigator.onLine || !this.active || this.lockScope) return { phase: "queued", key: stored.key };
    return (await this.run(stored.key, direct, false, verify)) ?? { phase: "queued", key: stored.key };
  }

  async retry(key: string, verify: (data: unknown) => boolean): Promise<SyncResult> {
    return (await this.run(key, undefined, true, verify)) ?? { phase: "queued", key };
  }

  async acknowledge(key: string) {
    if (!navigator.locks || !this.active || await this.verifyScope() !== "online") return false;
    try {
      const removed = await editQueue(this.key, (rows) => {
        if (!this.active || this.lockScope || rows[0]?.key !== key || rows[0].state !== "conflict") return { result: false };
        rows.shift();
        return { result: true, changed: true };
      });
      await this.update();
      if (removed) this.wake();
      return removed;
    } catch {
      await this.update();
      return false;
    }
  }

  private async send(intent: PendingIntent, verify?: (data: unknown) => boolean): Promise<Attempt> {
    const response = await fetch(`/api/${intent.path}`, {
      ...requestOptions(), method: "POST", body: intent.body,
      headers: { "Content-Type": "application/json", "Idempotency-Key": intent.key,
        "X-Carnival-Operator": this.scope.userId, "X-Carnival-Organization": this.scope.orgId },
    });
    const value = await json(response);
    if (response.ok) {
      if (!confirmedEnvelope(value, intent) || (verify && !verify(value.data))) return { phase: "retry" };
      return { phase: "confirmed", data: value.data, replayed: value.replayed, fresh: false };
    }
    const error = cause(response.status, value);
    if (response.status === 401 || sessionErrors.has(error.code)) {
      return { phase: "paused", reason: response.status === 401 || error.code === "UNAUTHENTICATED" ? "expired" : "scope" };
    }
    if (response.status === 403 && error.code === "FORBIDDEN") {
      // A session/org change between Better Auth and the transaction can
      // return FORBIDDEN. Recheck to distinguish it from permission denial.
      const identity = await this.verifyScope();
      if (identity !== "online") return identity === "unreachable" || identity === "offline"
        ? { phase: "retry", cause: error } : { phase: "paused", reason: identity };
    }
    if (response.status >= 500 || response.status === 429 || response.status === 408 || error.code === "BATCH_BUSY") {
      return { phase: "retry", cause: error, until: retryAfter(response) };
    }
    return { phase: "conflict", cause: error };
  }

  private async run(key?: string, direct?: Direct, manual = false, verify?: (data: unknown) => boolean): Promise<SyncResult | undefined> {
    if (!this.active || !navigator.locks || !navigator.onLine) return;
    try {
      return await navigator.locks.request(RUNNER_LOCK, { ifAvailable: true }, async (lock) => {
        if (!lock || !this.active) return;
        // On a manual attempt, do not drain unrelated work or bypass a
        // conflict, ordering, or an explicit Retry-After.
        while (this.active && !this.lockScope) {
          const intent = (await readQueue(this.key))[0];
          if (!intent) return key ? { phase: "gone" } : undefined;
          if (intent.state === "conflict") return key === intent.key ? { phase: "conflict", cause: intent.cause } : undefined;
          if ((key && key !== intent.key) || (manual || this.reconnected ? intent.retryAfter : intent.nextAt) > Date.now()) return;
          if (await this.verifyScope() !== "online" || !this.active || this.lockScope) return;
          this.reconnected = false;
          let result: Attempt;
          try {
            result = await this.send(intent, key ? verify : undefined);
          } catch {
            result = { phase: "retry" };
          }
          if (result.phase === "paused") {
            this.pause(result.reason);
            return;
          }
          const outcome = result;
          await editQueue(this.key, (rows) => {
            if (rows[0]?.key !== intent.key) throw new Error("Queue head changed during replay.");
            if (outcome.phase === "conflict") rows[0] = conflictEntry(intent, outcome.cause);
            else if (outcome.phase === "confirmed") rows.shift();
            else {
              const interval = Math.min(5_000 * 2 ** intent.tries, 60_000);
              rows[0] = { ...intent, tries: intent.tries + 1, retryAfter: outcome.until ?? 0,
                nextAt: Math.max(Date.now() + interval, outcome.until ?? 0) };
            }
            return { result: undefined, changed: true };
          });
          if (result.phase === "retry" && !result.cause) this.connection = navigator.onLine ? "unreachable" : "offline";
          await this.update();
          if (result.phase === "retry") return { phase: "queued", key: intent.key, cause: result.cause };
          if (result.phase === "conflict") return result;
          if (key) {
            const live = this.active && await this.verifyScope() === "online";
            if (!live) return { phase: "gone" };
            return { ...result, fresh: !result.replayed && !!direct && direct.key === intent.key
              && intent.tries === 0 && this.active && !this.lockScope && this.generation === direct.generation
              && document.visibilityState === "visible" && navigator.onLine && performance.now() - direct.started <= timeout };
          }
          // A background receipt is intentionally discarded; it must never
          // enter a station's physical handoff presentation.
        }
      });
    } catch {
      await this.update();
    }
  }
}
