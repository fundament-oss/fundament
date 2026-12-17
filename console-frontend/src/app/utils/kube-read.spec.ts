import { afterEach, describe, expect, it, vi } from 'vitest';
import kubeRead from './kube-read';

const NO_ANSWER = 'The cluster did not answer. Try again in a moment.';

describe('kubeRead', () => {
  afterEach(() => vi.unstubAllGlobals());

  const answer = (response: Response) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(response)),
    );

  it('passes on the answer, body included', async () => {
    answer(new Response(JSON.stringify({ items: [1] }), { status: 200 }));

    const response = await kubeRead('https://k8s-api.test/clusters/c1/api/v1/pods');

    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ items: [1] });
  });

  it('passes on a status without a body', async () => {
    answer(new Response(null, { status: 204 }));

    expect((await kubeRead('https://k8s-api.test/x')).status).toBe(204);
  });

  it('says the cluster did not answer when there is no answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
    );

    await expect(kubeRead('https://k8s-api.test/x')).rejects.toThrow(NO_ANSWER);
  });

  it('says the same when the body stalls after the headers', async () => {
    const stalled = new ReadableStream({
      start(controller) {
        controller.error(new DOMException('signal timed out', 'TimeoutError'));
      },
    });
    answer(new Response(stalled, { status: 200 }));

    await expect(kubeRead('https://k8s-api.test/x')).rejects.toThrow(NO_ANSWER);
  });
});
