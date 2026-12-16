/** How long a cluster may take to answer. Longer than Fundament's own APIs get:
 *  the request goes on to the cluster itself, and a list can be a large one. */
const KUBE_READ_TIMEOUT_MS = 15_000;

/**
 * Reads from a cluster through the kube-api-proxy. Rejects with a line a page
 * can show when there is no answer, or none in time: fetch would say "Failed to
 * fetch" to the first, and wait forever on the second.
 */
export default async function kubeRead(url: string): Promise<Response> {
  try {
    return await fetch(url, {
      credentials: 'include',
      signal: AbortSignal.timeout(KUBE_READ_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new Error('The cluster did not answer. Try again in a moment.', { cause });
  }
}
