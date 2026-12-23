// Live activity the database cannot show (brief task 8 follow-up): open streams and running sandbox commands.
// The front door counts streaming responses (text/event-stream) until their body ends or the client leaves;
// the helper client counts each command it is waiting on. Every change calls the listeners, so the engine
// re-checks idle and pushes a change to Pulsar at once, with no polling.
export class ActivityCounter {
  private n = 0;
  private readonly listeners = new Set<() => void>();

  get value(): number {
    return this.n;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Counts one piece of work; the returned function ends it (calling it twice ends it once). */
  begin(): () => void {
    this.n += 1;
    this.emit();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.n -= 1;
      this.emit();
    };
  }

  /** Counts the work while the promise is pending. */
  async track<T>(work: () => Promise<T>): Promise<T> {
    const end = this.begin();
    try {
      return await work();
    } finally {
      end();
    }
  }

  private emit(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // A listener's failure never breaks the counted work.
      }
    }
  }
}

export const openStreams = new ActivityCounter();
export const liveScripts = new ActivityCounter();

/** What each signed-in person has open right now, so it can be closed when they leave (account-delete.ts). */
const closers = new Map<string, Set<() => void>>();

/** Closes everything this engine user has open. A stream checks who is asking only when it opens. */
export function closeStreamsOf(user: string): void {
  for (const close of [...(closers.get(user) ?? [])]) close();
}

/** Counts a streaming response until its body is done or cancelled. Other responses pass through unchanged. */
export function countStream(response: Response, counter: ActivityCounter = openStreams, user?: string): Response {
  const type = response.headers.get("content-type") ?? "";
  if (!response.body || !type.includes("text/event-stream")) return response;
  const ended = counter.begin();
  const reader = response.body.getReader();
  let closed = false;
  let close = () => {};
  const end = () => {
    ended();
    if (user === undefined) return;
    const mine = closers.get(user);
    mine?.delete(close);
    if (mine?.size === 0) closers.delete(user);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (user === undefined) return;
      close = () => {
        closed = true;
        end();
        controller.close();
        void reader.cancel().catch(() => {});
      };
      closers.set(user, (closers.get(user) ?? new Set()).add(close));
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (closed) return;
        if (done) {
          end();
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        if (closed) return;
        end();
        controller.error(error);
      }
    },
    cancel(reason) {
      end();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
