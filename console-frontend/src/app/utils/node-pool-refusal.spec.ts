import { Code, ConnectError } from '@connectrpc/connect';

import { GENERIC_REFUSAL, describeRefusals, refusalReason } from './node-pool-refusal';

describe('refusalReason', () => {
  it('passes an unavailable machine type through in the API words', () => {
    const error = new ConnectError(
      'machine type small is not available for this organization in region local; ask a platform operator for access',
      Code.FailedPrecondition,
    );
    expect(refusalReason(error)).toBe(
      'machine type small is not available for this organization in region local; ask a platform operator for access',
    );
  });

  it('passes an over-quota refusal through in the API words', () => {
    const message =
      "node pools of machine type small in region local would total 6 nodes, over the organization's quota of 5; lower a node pool's maximum or ask a platform operator for a higher quota";
    expect(refusalReason(new ConnectError(message, Code.ResourceExhausted))).toBe(message);
  });

  it('keeps internal failures to a generic line', () => {
    expect(
      refusalReason(new ConnectError('failed to create node pool: pq: boom', Code.Internal)),
    ).toBe(GENERIC_REFUSAL);
    expect(refusalReason(new Error('network down'))).toBe(GENERIC_REFUSAL);
    expect(refusalReason(undefined)).toBe(GENERIC_REFUSAL);
  });
});

describe('describeRefusals', () => {
  it('names each pool with its own reason', () => {
    expect(
      describeRefusals([
        { name: 'workers', reason: 'over the quota of 5' },
        { name: 'spot', reason: GENERIC_REFUSAL },
      ]),
    ).toBe(`'workers': over the quota of 5; 'spot': ${GENERIC_REFUSAL}`);
  });
});
