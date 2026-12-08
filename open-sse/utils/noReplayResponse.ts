/**
 * In-process "never replay" marker for a provider response.
 *
 * An upstream dispatch may already have done work or incurred charges even if its
 * response is an error or empty. Mark the response so account and combo fallback
 * do not send a second request.
 *
 * Identity lives in a WeakSet keyed by the Response object, like the provider-probe and
 * empty-turn markers; a wrapped/cloned Response must inherit it explicitly. It is never
 * read from, or written to, anything a client can send.
 */
const noReplayResponses = new WeakSet<Response>();
const noReplayDispatches = new WeakSet<AbortSignal>();
const dispatchObservers = new WeakMap<AbortSignal, readonly { dispatched: boolean }[]>();

/** Observe only generation dispatched by this target or one of its derived signals. */
export function observeNoReplayDispatch(signal: AbortSignal): () => boolean {
  const state = { dispatched: false };
  dispatchObservers.set(signal, [...(dispatchObservers.get(signal) ?? []), state]);
  return () => state.dispatched;
}

/** Carry attempt-owned observers through a newly composed abort signal. */
export function inheritNoReplayDispatch(
  source: AbortSignal | null | undefined,
  destination: AbortSignal
): AbortSignal {
  const observers = source && dispatchObservers.get(source);
  if (observers && source !== destination) {
    const existing = dispatchObservers.get(destination);
    dispatchObservers.set(
      destination,
      existing ? [...new Set([...existing, ...observers])] : observers
    );
  }
  return destination;
}

/** Record dispatch on the executor's response-start signal, before the response exists. */
export function markNoReplayDispatch(signal?: AbortSignal | null): void {
  if (!signal) return;
  noReplayDispatches.add(signal);
  for (const state of dispatchObservers.get(signal) ?? []) state.dispatched = true;
}

export function hasNoReplayDispatch(signal: AbortSignal): boolean {
  return noReplayDispatches.has(signal);
}

export function markNoReplayResponse<T extends Response | null | undefined>(response: T): T {
  if (response) noReplayResponses.add(response);
  return response;
}

export function isNoReplayResponse(response: unknown): boolean {
  return (
    typeof response === "object" && response !== null && noReplayResponses.has(response as Response)
  );
}

export function inheritNoReplayResponse(source: Response, destination: Response): Response {
  if (isNoReplayResponse(source)) markNoReplayResponse(destination);
  return destination;
}
