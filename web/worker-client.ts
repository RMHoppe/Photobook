// worker-client.ts — one request/reply client for a module worker, shared by
// the photo-analysis (face-detect.ts), signature (similarity.ts) and proxy
// decode (sidebar-left.ts) front ends.
//
// The worker starts on the first call. Each request carries a `reqId` and the
// worker answers with the same id. When the worker cannot start or raises an
// error event, every request in flight rejects and the crash is counted; the
// next call starts a fresh worker until `maxCrashes` is reached, after which
// the client stays off for the session (as after `disable()`).
// Main-thread code, plus decode-worker.ts for its nested HEIC workers; the
// other workers import only the `WorkerCtx` type (erased at compile time).

/** Minimal typed view of a dedicated-worker scope. Worker globals aren't in
 *  the DOM lib the rest of the app uses, so each worker casts `self` to it. */
export interface WorkerCtx {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
}

export interface WorkerClient<Req extends { reqId: number }, Reply extends { reqId: number }> {
  /** Post `msg` with a fresh reqId. Null when no worker is available (off,
   *  or it failed to start just now); the promise rejects if it crashes. */
  call(msg: Omit<Req, 'reqId'>, transfer?: Transferable[]): Promise<Reply> | null;
  /** False once the client is off for the session. */
  available(): boolean;
  /** Stop for the session: terminate the worker, reject everything in flight. */
  disable(): void;
}

/** A client for the module worker at `url` (resolve it against the caller's
 *  `import.meta.url`). `label` names it in console warnings. */
export function workerClient<Req extends { reqId: number }, Reply extends { reqId: number }>(
  url: URL,
  label: string,
  maxCrashes = 1,
): WorkerClient<Req, Reply> {
  const pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>();
  let worker: Worker | null = null;
  let crashes = 0;
  let off = false;
  let nextReqId = 1;

  function stop(reason: string): void {
    worker?.terminate();
    worker = null;
    for (const p of pending.values()) p.reject(new Error(reason));
    pending.clear();
  }

  function crashed(reason: string): void {
    if (++crashes >= maxCrashes) off = true;
    stop(reason);
  }

  function getWorker(): Worker | null {
    if (off) return null;
    if (worker) return worker;
    try {
      worker = new Worker(url, { type: 'module' });
    } catch (err) {
      console.warn(`${label} unavailable:`, err);
      crashed(`${label} worker failed to start`);
      return null;
    }
    worker.addEventListener('message', (e: MessageEvent) => {
      const reply = e.data as Reply;
      const p = pending.get(reply.reqId);
      if (!p) return;
      pending.delete(reply.reqId);
      p.resolve(reply);
    });
    worker.addEventListener('error', (e) => {
      console.warn(`${label} worker crashed:`, e.message);
      crashed(`${label} worker crashed`);
    });
    return worker;
  }

  return {
    call(msg, transfer = []) {
      const w = getWorker();
      if (!w) return null;
      const reqId = nextReqId++;
      return new Promise<Reply>((resolve, reject) => {
        pending.set(reqId, { resolve, reject });
        w.postMessage({ ...msg, reqId }, transfer);
      });
    },
    available: () => !off,
    disable() {
      off = true;
      stop(`${label} disabled`);
    },
  };
}

/** A copy of `src` whose longest side is at most `maxPx` (never upscaled). */
export function downscaleBitmap(src: ImageBitmap, maxPx: number): Promise<ImageBitmap> {
  const scale = Math.min(1, maxPx / Math.max(src.width, src.height));
  return createImageBitmap(src, {
    resizeWidth: Math.max(1, Math.round(src.width * scale)),
    resizeHeight: Math.max(1, Math.round(src.height * scale)),
    resizeQuality: 'medium',
  });
}
