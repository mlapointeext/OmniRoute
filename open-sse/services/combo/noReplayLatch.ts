import { errorResponse } from "../../utils/error.ts";
import {
  inheritNoReplayDispatch,
  isNoReplayResponse,
  markNoReplayResponse,
} from "../../utils/noReplayResponse.ts";
import { COMBO_HEDGE_CANCELLED_REASON } from "./comboAbortReasons.ts";
import type { HandleComboChatOptions } from "./types.ts";

type ComboInner = (options: HandleComboChatOptions) => Promise<Response>;

/** What the strategy sees instead of a latched failure: 499 already means "stop the loop". */
const stopStrategy = () => errorResponse(499, "No-replay response latched");

/**
 * Once a non-replayable provider dispatches a request, no other combo target may replay it.
 *
 * The first target response carrying the no-replay marker (open-sse/utils/noReplayResponse.ts)
 * becomes the combo's final answer — success, error or empty reply alike. The latch sits
 * where the strategy code receives target responses, cancels the targets still in flight
 * and stops the strategy with a 499, so a failure is neither waited on nor charged to
 * another target. The caller's abort signal stays the strategy's own: every combo runs
 * through here, and one without a marked response must behave as if the latch were absent.
 * State is local to this invocation.
 */
export async function runComboWithNoReplayLatch(
  options: HandleComboChatOptions,
  inner: ComboInner
): Promise<Response> {
  const activeAttempts = new Set<AbortController>();
  let latched: Response | null = null;
  let selectedResponse: Response | null = null;
  const releaseLatchedClone = (): void => {
    if (latched !== selectedResponse) void latched?.body?.cancel().catch(() => {});
  };
  const latchNoReplayResponse = (result: Response, supersedes?: Response): Response => {
    if (latched) {
      // First-output validation can replace only its own provisional stream.
      if (supersedes === selectedResponse) {
        releaseLatchedClone();
        latched = result;
        selectedResponse = result;
      }
      return stopStrategy();
    }
    selectedResponse = result;
    latched = result.ok ? markNoReplayResponse(result.clone()) : result;
    for (const competingAttempt of activeAttempts) {
      competingAttempt.abort(new Error(COMBO_HEDGE_CANCELLED_REASON));
    }
    activeAttempts.clear();
    return result.ok ? result : stopStrategy();
  };
  const handleSingleModel: HandleComboChatOptions["handleSingleModel"] = async (
    body,
    model,
    target
  ) => {
    if (latched) return stopStrategy();
    const parentSignal = target?.modelAbortSignal;
    const attempt = parentSignal ? new AbortController() : null;
    // A competing response may keep streaming after its headers have returned.
    if (attempt) activeAttempts.add(attempt);
    const result = await options.handleSingleModel(
      body,
      model,
      parentSignal && attempt
        ? {
            ...target,
            modelAbortSignal: inheritNoReplayDispatch(
              parentSignal,
              AbortSignal.any([attempt.signal, parentSignal])
            ),
          }
        : target
    );
    if (!isNoReplayResponse(result)) return result;
    if (attempt) activeAttempts.delete(attempt);
    return latchNoReplayResponse(result);
  };
  let response: Response;
  try {
    response = await inner({ ...options, handleSingleModel, latchNoReplayResponse });
  } catch (error) {
    if (!latched) throw error;
    return latched;
  }
  if (isNoReplayResponse(response)) {
    if (latched !== response) releaseLatchedClone();
    return response;
  }
  return latched ?? response;
}
