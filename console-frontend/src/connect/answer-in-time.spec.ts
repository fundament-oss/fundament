import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError, type StreamRequest, type UnaryRequest } from '@connectrpc/connect';
import { READ_TIMEOUT_MS, SLOW_TIMEOUT_MS, answerInTime } from './answer-in-time';

/** A call nobody answers: it only ends when its signal is aborted, if then. */
function call(
  method: string,
  {
    slow,
    listens = true,
    stream = false,
  }: { slow?: string[]; listens?: boolean; stream?: boolean } = {},
) {
  const caller = new AbortController();
  let sent: AbortSignal | undefined;
  const next = vi.fn(
    (req: UnaryRequest | StreamRequest) =>
      new Promise<never>((_, reject) => {
        sent = req.signal;
        if (listens) req.signal.addEventListener('abort', () => reject(req.signal.reason));
      }),
  );
  const req = {
    stream,
    method: { name: method },
    service: { typeName: 'test.v1.ThingService' },
    signal: caller.signal,
  } as unknown as UnaryRequest;
  const outcome = vi.fn();
  answerInTime({ slow })(next)(req).catch((reason: unknown) => outcome(reason));
  return { caller, outcome, sent: () => sent };
}

describe('answerInTime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives up on a read that gets no answer, and takes the request down', async () => {
    const { outcome, sent } = call('ListThings');

    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
    expect(outcome).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(ConnectError.from(outcome.mock.calls[0][0]).code).toBe(Code.DeadlineExceeded);
    expect(sent()?.aborted).toBe(true);
  });

  // A transport's fetch can be waiting for the organization to send along.
  it('gives up on a read whose request does not listen to the signal', async () => {
    const { outcome } = call('GetThing', { listens: false });

    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);

    expect(outcome).toHaveBeenCalledOnce();
  });

  it.each([
    ['a call that changes something', 'CreateThing', undefined],
    ['a read of a slow service', 'GetThing', ['test.v1.ThingService']],
    ['a slow read', 'GetThing', ['test.v1.ThingService/GetThing']],
  ])('gives %s longer', async (_, method, slow) => {
    const { outcome } = call(method, { slow });

    await vi.advanceTimersByTimeAsync(SLOW_TIMEOUT_MS - 1);
    expect(outcome).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toHaveBeenCalledOnce();
  });

  it('leaves a stream open', async () => {
    const { outcome } = call('TailThings', { stream: true });

    await vi.advanceTimersByTimeAsync(SLOW_TIMEOUT_MS * 10);

    expect(outcome).not.toHaveBeenCalled();
  });

  it('passes on that the caller has gone', async () => {
    const { caller, sent } = call('ListThings');

    caller.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(sent()?.aborted).toBe(true);
  });
});
