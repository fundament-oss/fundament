/** How long a cluster may take to answer. Longer than Fundament's own APIs get:
 *  the request goes on to the cluster itself, and a list can be a large one. */
const KUBE_READ_TIMEOUT_MS = 15_000;

/** Statuses whose response may not carry a body, not even an empty one. */
const NO_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * Reads from a cluster through the kube-api-proxy. Rejects with a line a page
 * can show when there is no answer, or none in time: fetch would say "Failed to
 * fetch" to the first, and wait forever on the second.
 *
 * The body is read here, within the same time limit, so a cluster that sends
 * its headers and then stalls gets the same line rather than an abort error out
 * of the caller's `json()`.
 */
export default async function kubeRead(url: string): Promise<Response> {
  try {
    const response = await fetch(url, {
      credentials: 'include',
      signal: AbortSignal.timeout(KUBE_READ_TIMEOUT_MS),
    });
    const body = NO_BODY.has(response.status) ? null : await response.arrayBuffer();
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (cause) {
    throw new Error('The cluster did not answer. Try again in a moment.', { cause });
  }
}
