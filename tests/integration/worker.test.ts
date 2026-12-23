// How the worker runs its steps. What each step does is tested in tests/pipeline; here each is a stand-in.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDeps } from '../../src/contracts/deps.ts';
import { deliverDue, sendsDone, stopSending } from '../../src/pipeline/deliver.ts';
import { queueDigests } from '../../src/pipeline/digests.ts';
import { fetchesDone, runFetchTick, runStaleTick } from '../../src/pipeline/fetch.ts';
import { runRetention } from '../../src/pipeline/retention.ts';
import { createWorker } from '../../src/worker/run.ts';

vi.mock('../../src/pipeline/deliver.ts', () => ({ deliverDue: vi.fn(), sendsDone: vi.fn(), stopSending: vi.fn() }));
vi.mock('../../src/pipeline/digests.ts', () => ({ queueDigests: vi.fn() }));
vi.mock('../../src/pipeline/fetch.ts', () => ({ runFetchTick: vi.fn(), runStaleTick: vi.fn(), fetchesDone: vi.fn() }));
vi.mock('../../src/pipeline/retention.ts', () => ({ runRetention: vi.fn() }));

const steps = { fetch: vi.mocked(runFetchTick), stale: vi.mocked(runStaleTick), digests: vi.mocked(queueDigests), deliver: vi.mocked(deliverDue), retention: vi.mocked(runRetention) };
const waits = { fetches: vi.mocked(fetchesDone), sends: vi.mocked(sendsDone) };
type Step = keyof typeof steps;
const NAMES = Object.keys(steps) as Step[];

let logged: string[];
beforeEach(() => {
  for (const mock of [...Object.values(steps), ...Object.values(waits)]) mock.mockReset().mockResolvedValue(undefined);
  logged = [];
  vi.spyOn(console, 'error').mockImplementation((line) => void logged.push(String(line)));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

const deps = {} as AppDeps;
const T0 = new Date('2026-12-10T12:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const HOUR = 3600;
const never = () => new Promise<void>(() => {});
function held() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}
/** Long enough for what is not awaited to have started. */
const soon = () => new Promise((resolve) => setTimeout(resolve, 30));
const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), ms))]);

describe('a tick', () => {
  it('runs every step with the time it is given', async () => {
    await createWorker(deps).tick(at(0));
    await soon();
    for (const name of NAMES) {
      expect(steps[name], name).toHaveBeenCalledExactlyOnceWith(deps, at(0));
    }
  });

  it('does not wait for fetches, and starts new ones while old ones run', async () => {
    steps.fetch.mockImplementation(never);
    const worker = createWorker(deps);
    for (const s of [0, 15, 30]) expect(await within(worker.tick(at(s)), 1000)).toBe('done');
    for (const name of ['fetch', 'stale', 'digests', 'deliver'] as const) expect(steps[name], name).toHaveBeenCalledTimes(3);
  });

  it.each(['stale', 'digests', 'deliver'] as const)('never runs %s twice at once, and runs it again afterwards', async (name) => {
    const slow = held();
    steps[name].mockImplementationOnce(() => slow.promise);
    const worker = createWorker(deps);
    const first = worker.tick(at(0));
    await soon();
    const others = [worker.tick(at(15)), worker.tick(at(30))];
    await soon();
    expect(steps[name]).toHaveBeenCalledTimes(1);
    expect(steps.fetch, 'fetches go on').toHaveBeenCalledTimes(3);
    slow.release();
    await Promise.all([first, ...others]);
    const before = steps[name].mock.calls.length;
    await worker.tick(at(45));
    expect(steps[name]).toHaveBeenCalledTimes(before + 1);
    expect(steps[name]).toHaveBeenLastCalledWith(deps, at(45));
  });

  it.each(NAMES)('goes on when %s fails, now and next time', async (name) => {
    const failures: [string, () => Promise<void>][] = [
      ['rejects', async () => { throw new Error('invented failure'); }],
      ['throws', () => { throw new Error('invented failure'); }],
    ];
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      for (const [how, fail] of failures) {
        for (const mock of Object.values(steps)) mock.mockClear();
        logged = [];
        steps[name].mockImplementation(fail);
        const worker = createWorker(deps);
        await worker.tick(at(0));
        await worker.tick(at(15));
        await soon();
        for (const other of NAMES.filter((n) => n !== name && n !== 'retention')) {
          expect(steps[other], `${other} when ${name} ${how}`).toHaveBeenCalledTimes(2);
        }
        expect(steps.retention).toHaveBeenCalled();
        expect(logged.join(), 'the failure is logged').toContain('invented failure');
      }
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('retention', () => {
  it('runs at the start and then once a day', async () => {
    const worker = createWorker(deps);
    for (const s of [0, 15, 30, HOUR, 11 * HOUR]) await worker.tick(at(s));
    await soon();
    expect(steps.retention).toHaveBeenCalledTimes(1);
    await worker.tick(at(24 * HOUR + 15));
    await worker.tick(at(24 * HOUR + 30));
    await soon();
    expect(steps.retention).toHaveBeenCalledTimes(2);
  });

  it('still runs after a clock that was far ahead was put right', async () => {
    const worker = createWorker(deps);
    await worker.tick(at(400 * 24 * HOUR));
    await worker.tick(at(0));
    await worker.tick(at(HOUR));
    await soon();
    expect(steps.retention).toHaveBeenCalledTimes(2);
    expect(steps.retention).toHaveBeenLastCalledWith(deps, at(0));
  });

  it('holds up nothing, however long it takes', async () => {
    steps.retention.mockImplementation(never);
    const worker = createWorker(deps);
    void worker.tick(at(0));
    await soon();
    void worker.tick(at(15));
    await soon();
    for (const name of ['fetch', 'stale', 'digests', 'deliver'] as const) expect(steps[name], name).toHaveBeenCalledTimes(2);
  });
});

describe('stop', () => {
  it('starts nothing any more', async () => {
    const worker = createWorker(deps);
    await worker.stop();
    await worker.tick(at(0));
    await soon();
    for (const name of NAMES) expect(steps[name], name).not.toHaveBeenCalled();
  });

  it('ends the deliveries that run, and starts no later step of the round', async () => {
    const slow = held();
    steps.stale.mockImplementation(() => slow.promise);
    vi.mocked(stopSending).mockClear();
    const worker = createWorker(deps);
    void worker.tick(at(0));
    await soon();
    const stopped = worker.stop();
    expect(stopSending).toHaveBeenCalledTimes(1);
    slow.release();
    await stopped;
    expect(steps.digests).not.toHaveBeenCalled();
    expect(steps.deliver).not.toHaveBeenCalled();
  });

  it.each(['fetches', 'sends'] as const)('waits for the %s that run', async (which) => {
    const running = held();
    waits[which].mockImplementation(() => running.promise);
    const worker = createWorker(deps);
    await worker.tick(at(0));
    const stopped = worker.stop();
    expect(await within(stopped, 100)).toBe('waiting');
    running.release();
    expect(await within(stopped, 1000)).toBe('done');
  });

  it('waits for the round that runs, and asks about sends only when none can start', async () => {
    const slow = held();
    steps.stale.mockImplementation(() => slow.promise);
    const worker = createWorker(deps);
    const round = worker.tick(at(0));
    await soon();
    const stopped = worker.stop();
    expect(await within(stopped, 100)).toBe('waiting');
    slow.release();
    await Promise.all([round, stopped]);
    await soon();
    const last = (mock: { mock: { invocationCallOrder: number[] } }) => Math.max(0, ...mock.mock.invocationCallOrder);
    expect(waits.sends).toHaveBeenCalled();
    expect(waits.fetches).toHaveBeenCalled();
    expect(last(steps.deliver)).toBeLessThan(last(waits.sends));
    expect(last(steps.fetch)).toBeLessThan(last(waits.fetches));
  });

  it.each(['fetches', 'sends', 'a step'] as const)('gives up on %s that never end after the time given', async (which) => {
    if (which === 'a step') steps.stale.mockImplementation(never);
    else waits[which].mockImplementation(never);
    const worker = createWorker(deps);
    void worker.tick(at(0));
    await soon();
    const stopped = worker.stop(300);
    expect(await within(stopped, 100)).toBe('waiting');
    expect(await within(stopped, 2000)).toBe('done');
  });

  it('ends even when what it waits for fails', async () => {
    waits.sends.mockRejectedValue(new Error('invented failure'));
    waits.fetches.mockRejectedValue(new Error('invented failure'));
    expect(await within(createWorker(deps).stop(), 1000)).toBe('done');
  });
});
