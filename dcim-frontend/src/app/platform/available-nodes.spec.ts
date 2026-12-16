import { availableNodes, freeMachines } from './available-nodes';

const free = freeMachines([
  { size: 'c1-medium-x86', allocatable: 2 },
  { size: 'c1-medium-x86', allocatable: 1 },
  { size: 'c1-small-x86', allocatable: 0 },
]);

describe('freeMachines', () => {
  it('adds up the partitions that hold a size', () => {
    expect(free.get('c1-medium-x86')).toBe(3);
    expect(free.get('c1-small-x86')).toBe(0);
  });
});

describe('availableNodes', () => {
  it('counts a machine type once, however many pools use it', () => {
    const pools = ['c1-small-x86', 'c1-medium-x86', 'c1-medium-x86'].map((machineType) => ({
      machineType,
    }));
    expect(availableNodes(pools, free)).toEqual({
      count: 3,
      machineTypes: ['c1-medium-x86', 'c1-small-x86'],
    });
  });

  it('tells none free from not known to metal-stack', () => {
    expect(availableNodes([{ machineType: 'c1-small-x86' }], free)?.count).toBe(0);
    expect(availableNodes([{ machineType: 'local' }], free)).toBeUndefined();
    expect(availableNodes([], free)).toBeUndefined();
  });
});
