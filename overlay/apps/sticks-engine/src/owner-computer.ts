// "Use this computer" (Hermes Agent 1.0 idea, thread "Argue for staying on Rakazo with Hermes ideas", 2026-12-11).
// A Stick may work on the owner's own PC, only through the desktop app, only while the owner has switched it on.
// Off by default. A grant lives only while the app keeps asking for work (heartbeat): closing the app ends it, and
// nothing is stored, so a restart of the engine also ends every grant.
//
// Flow: the desktop app POSTs /allow, then long-polls GET /next for actions; the Stick's built-in "this-computer"
// plugin POSTs /act, which queues one action for that grant and waits for the app's POST /result. Stop = /revoke.

export const HEARTBEAT_MS = 90_000;
export const ACTION_TIMEOUT_MS = 30_000;
export const ACTIONS = ["screenshot", "click", "double_click", "move", "type", "key", "scroll"] as const;
export type ActionKind = (typeof ACTIONS)[number];

export type Action = { id: string; kind: ActionKind; x?: number; y?: number; text?: string; keys?: string; dy?: number };
export type ActionResult = { ok: boolean; image_png_base64?: string; error?: string };

type Grant = {
  stickId: string;
  org: string;
  userId: string;
  device: string;
  /** The sign-in it was let in from (held-sign-ins.ts). */
  login: string;
  seenAt: number;
  queue: Action[];
  waiters: Array<(a: Action | undefined) => void>;
};

export class OwnerComputerError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 504, message: string) {
    super(message);
  }
}

/** Checks a Stick's request. Pure; tested. */
export function parseAction(body: Record<string, unknown>, id: string): Action {
  const kind = body.action;
  if (typeof kind !== "string" || !(ACTIONS as readonly string[]).includes(kind)) {
    throw new OwnerComputerError(400, `action must be one of ${ACTIONS.join(", ")}`);
  }
  const num = (k: string) => (typeof body[k] === "number" && Number.isFinite(body[k]) ? (body[k] as number) : undefined);
  const a: Action = { id, kind: kind as ActionKind };
  if (kind === "click" || kind === "double_click" || kind === "move") {
    const x = num("x");
    const y = num("y");
    if (x === undefined || y === undefined) throw new OwnerComputerError(400, `${kind} needs x and y`);
    a.x = x;
    a.y = y;
  }
  if (kind === "type") {
    if (typeof body.text !== "string" || !body.text) throw new OwnerComputerError(400, "type needs text");
    a.text = body.text.slice(0, 2000);
  }
  if (kind === "key") {
    if (typeof body.keys !== "string" || !body.keys) throw new OwnerComputerError(400, "key needs keys, like ctrl+s");
    a.keys = body.keys.slice(0, 64);
  }
  if (kind === "scroll") a.dy = num("dy") ?? 3;
  return a;
}

export class OwnerComputer {
  private readonly grants = new Map<string, Grant>(); // by Stick id: one computer per Stick at a time
  private readonly pending = new Map<string, { stickId: string; done: (r: ActionResult) => void }>();
  private seq = 0;

  constructor(private readonly clock: () => number = Date.now) {}

  private live(stickId: string): Grant | undefined {
    const g = this.grants.get(stickId);
    if (g && this.clock() - g.seenAt > HEARTBEAT_MS) {
      this.end(stickId);
      return undefined;
    }
    return g;
  }

  allow(stickId: string, org: string, userId: string, device: string, login = ""): void {
    if (!device) throw new OwnerComputerError(400, "device is required");
    const old = this.grants.get(stickId);
    const same = old && old.device === device && old.login === login && old.userId === userId;
    if (old && !same) this.end(stickId);
    this.grants.set(stickId, same ? { ...old, seenAt: this.clock() } : { stickId, org, userId, device, login, seenAt: this.clock(), queue: [], waiters: [] });
  }

  /** Stop: ends the grant and fails what was waiting. */
  end(stickId: string): void {
    const g = this.grants.get(stickId);
    if (!g) return;
    this.grants.delete(stickId);
    for (const w of g.waiters) w(undefined);
    for (const [id, p] of this.pending) {
      if (p.stickId === stickId) {
        this.pending.delete(id);
        p.done({ ok: false, error: "the owner stopped this" });
      }
    }
  }

  /** Ends every grant a person gave: they left the business. */
  endFor(userId: string): void {
    for (const g of [...this.grants.values()]) if (g.userId === userId) this.end(g.stickId);
  }

  status(stickId: string): { in_use: boolean; device?: string; user_id?: string; login?: string } {
    const g = this.live(stickId);
    return g ? { in_use: true, device: g.device, user_id: g.userId, login: g.login } : { in_use: false };
  }

  /** The app asks for the next action (long poll). Refreshes the heartbeat. Undefined after `waitMs`. */
  async next(stickId: string, device: string, waitMs: number): Promise<Action | undefined> {
    const g = this.live(stickId);
    if (!g || g.device !== device) throw new OwnerComputerError(404, "not allowed on this computer");
    g.seenAt = this.clock();
    const ready = g.queue.shift();
    if (ready) return ready;
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        g.waiters = g.waiters.filter((w) => w !== take);
        resolve(undefined);
      }, waitMs);
      t.unref?.();
      const take = (a: Action | undefined) => {
        clearTimeout(t);
        resolve(a);
      };
      g.waiters.push(take);
    });
  }

  /** The Stick acts. Rejects at once when the owner has not allowed it. */
  async act(stickId: string, body: Record<string, unknown>, timeoutMs = ACTION_TIMEOUT_MS): Promise<ActionResult> {
    const g = this.live(stickId);
    if (!g) throw new OwnerComputerError(409, "The owner has not allowed you to use their computer. Ask them to switch on Use this computer in the desktop app.");
    const action = parseAction(body, `oc_${++this.seq}`);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(action.id);
        reject(new OwnerComputerError(504, "the computer did not answer in time"));
      }, timeoutMs);
      t.unref?.();
      this.pending.set(action.id, {
        stickId,
        done: (r) => {
          clearTimeout(t);
          resolve(r);
        },
      });
      const waiter = g.waiters.shift();
      if (waiter) waiter(action);
      else g.queue.push(action);
    });
  }

  /** The app reports one action's outcome. Only the device holding the grant may answer. */
  result(stickId: string, device: string, actionId: string, r: ActionResult): void {
    const g = this.live(stickId);
    if (!g || g.device !== device) throw new OwnerComputerError(404, "not allowed on this computer");
    const p = this.pending.get(actionId);
    if (!p || p.stickId !== stickId) throw new OwnerComputerError(404, "unknown action");
    this.pending.delete(actionId);
    g.seenAt = this.clock();
    p.done({ ok: r.ok === true, image_png_base64: typeof r.image_png_base64 === "string" ? r.image_png_base64 : undefined, error: typeof r.error === "string" ? r.error : undefined });
  }
}

/** The built-in plugin a Stick uses. Same shape as duty.ts. */
export function ownerComputerPluginDocument(engineUrl: string): unknown {
  const stick = { stick_id: { type: "string", description: "This Stick's id" }, thread_id: { type: "string", description: "The chat, if the id is not known" } };
  return {
    openapi: "3.0.3",
    info: { title: "This computer", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      "/internal/owner-computer/act": {
        post: {
          operationId: "use_owner_computer",
          summary:
            "Work on the owner's own computer, only when they have switched on Use this computer in the desktop app. Start with a screenshot. Never type passwords or pay, and never write, download or run a program or a script there; ask the owner instead.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["action"],
                  properties: {
                    ...stick,
                    action: { type: "string", enum: [...ACTIONS] },
                    x: { type: "number" },
                    y: { type: "number" },
                    text: { type: "string" },
                    keys: { type: "string", description: "like ctrl+s or enter" },
                    dy: { type: "number", description: "scroll lines, negative is up" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "ok, and a screenshot for screenshot" }, "409": { description: "not allowed now" } },
        },
      },
    },
  };
}
