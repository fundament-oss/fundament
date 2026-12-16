import { Code, ConnectError, type Interceptor } from '@connectrpc/connect';

/** How long a read may take before the API counts as not answering. */
export const READ_TIMEOUT_MS = 10_000;

/**
 * How long everything else may take: a call that changes something, and a read
 * that is known to be slow. Past the 15 seconds the gateway allows, so where
 * there is a gateway its answer comes first, and this only ends a call that
 * nothing else would.
 */
export const SLOW_TIMEOUT_MS = 20_000;

const READ = /^(Get|List)/;

/**
 * Gives up on a call that gets no answer, which fetch itself never does: a page
 * would otherwise stay on its loading state for as long as it is open.
 *
 * Not the transport's `defaultTimeoutMs`. That announces the deadline in a
 * `Connect-Timeout-Ms` header, which authn-api's CORS policy does not allow, so
 * the browser would refuse to send the session check at all. It would also cut
 * off streams, which stay open on purpose; those are left alone here.
 *
 * `slow` names the reads that get the longer limit: a service by its type name,
 * for all of its reads, or one of them as `service/method`.
 */
export function answerInTime({
  readTimeoutMs = READ_TIMEOUT_MS,
  slow = [],
}: { readTimeoutMs?: number; slow?: string[] } = {}): Interceptor {
  return (next) => async (req) => {
    if (req.stream) return next(req);

    const service = req.service.typeName;
    const quick =
      READ.test(req.method.name) &&
      !slow.includes(service) &&
      !slow.includes(`${service}/${req.method.name}`);
    const timeoutMs = quick ? readTimeoutMs : SLOW_TIMEOUT_MS;

    const abort = new AbortController();
    const passOn = () => abort.abort(req.signal.reason);
    if (req.signal.aborted) passOn();
    else req.signal.addEventListener('abort', passOn, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const outOfTime = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new ConnectError('the API did not answer in time', Code.DeadlineExceeded);
        abort.abort(error);
        reject(error);
      }, timeoutMs);
    });

    // Raced rather than left to the aborted fetch to fail: a transport's fetch
    // may be waiting for something else first, such as the organization to send
    // along, and that does not listen to the signal.
    try {
      return await Promise.race([next({ ...req, signal: abort.signal }), outOfTime]);
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener('abort', passOn);
    }
  };
}
