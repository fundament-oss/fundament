import { When, Then } from '@cucumber/cucumber';
import { expect } from '@playwright/test';
import tls from 'node:tls';
import { ICustomWorld } from '../support/world.ts';

interface Handshake {
  protocol?: string;
  group?: string;
  error?: Error;
}

let handshake: Handshake | undefined;

// Completes a TLS handshake with the console's host and closes the socket.
// The certificate is not verified: these scenarios are about what the Gateway
// negotiates, and nothing is sent over the session.
function openSession(
  consoleUrl: string,
  options: tls.ConnectionOptions,
): Promise<Handshake> {
  const url = new URL(consoleUrl);
  return new Promise((resolve) => {
    const socket = tls.connect({
      host: url.hostname,
      port: Number(url.port || 443),
      servername: url.hostname,
      rejectUnauthorized: false,
      timeout: 10_000,
      ...options,
    });
    socket.once('secureConnect', () => {
      // Node reports a TLS 1.3 group as { type: 'TLSGroup', name }.
      const key = socket.getEphemeralKeyInfo() as { name?: string };
      resolve({ protocol: socket.getProtocol() ?? undefined, group: key.name });
      socket.end();
    });
    socket.once('timeout', () => socket.destroy(new Error('TLS handshake timed out')));
    socket.once('error', (error) => resolve({ error }));
  });
}

When(
  'I open a TLS session with the console',
  async function (this: ICustomWorld) {
    handshake = await openSession(this.consoleUrl!, {});
  },
);

When(
  'I open a TLS session with the console offering only {string}',
  async function (this: ICustomWorld, group: string) {
    handshake = await openSession(this.consoleUrl!, { ecdhCurve: group });
  },
);

When(
  'I open a TLS session with the console with at most {string}',
  async function (this: ICustomWorld, version: string) {
    handshake = await openSession(this.consoleUrl!, {
      maxVersion: version as tls.SecureVersion,
    });
  },
);

Then(
  'the TLS session should use {string}',
  async function (this: ICustomWorld, protocol: string) {
    expect(handshake!.error).toBeUndefined();
    expect(handshake!.protocol).toBe(protocol);
  },
);

Then(
  'the key exchange group should be {string}',
  async function (this: ICustomWorld, group: string) {
    expect(handshake!.group).toBe(group);
  },
);

Then('the TLS handshake should fail', async function (this: ICustomWorld) {
  // A timeout is not a refusal: the Gateway must answer with a TLS alert.
  expect(handshake!.error).toBeDefined();
  expect(handshake!.error!.message).not.toContain('timed out');
  expect(handshake!.protocol).toBeUndefined();
});
