import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import {
  SmrExecutionEngine,
  computeDeterministicStateDigest,
} from './arch-svc-025.service.ts';

function createDeterministicReplica(nodeId) {
  const localState = new Map();
  let lastSeq = -1;
  return {
    nodeId,
    applyCommand(cmd) {
      if (cmd.op === 'SET') {
        localState.set(cmd.key, cmd.value ?? 0);
      } else if (cmd.op === 'ADD') {
        localState.set(cmd.key, (localState.get(cmd.key) ?? 0) + (cmd.value ?? 0));
      } else if (cmd.op === 'DELETE') {
        localState.delete(cmd.key);
      }
      lastSeq = Math.max(lastSeq, cmd.sequence);
      return {
        stateDigest: computeDeterministicStateDigest(localState, lastSeq),
      };
    },
  };
}

describe('SmrExecutionEngine [ARCH-CORE-025] (#6271)', () => {
  it('replicates commands deterministically across replica nodes and records telemetry', async () => {
    const r1 = createDeterministicReplica('replica-1');
    const r2 = createDeterministicReplica('replica-2');
    const engine = new SmrExecutionEngine({
      nodeId: 'leader-1',
      replicas: [r1, r2],
    });

    const outcome = await engine.replicateCommand({
      commandId: 'cmd-1',
      sequence: 1,
      op: 'SET',
      key: 'score:alice',
      value: 150,
    });

    assert.equal(outcome.deterministic, true);
    assert.equal(outcome.nodeReports.length, 2);
    assert.equal(engine.getMetricsSnapshot().commandsCommittedTotal, 1);
    assert.ok(engine.getSpans().length >= 1);
    assert.ok(engine.getLogs().length >= 1);
  });

  it('detects non-deterministic replica divergence and retries with backoff', async () => {
    const goodReplica = createDeterministicReplica('replica-ok');
    let failOnce = true;
    const divergingReplica = {
      nodeId: 'replica-divergent',
      applyCommand(cmd) {
        if (failOnce) {
          failOnce = false;
          return {
            stateDigest: crypto.createHash('sha256').update('divergent').digest('hex'),
          };
        }
        return goodReplica.applyCommand(cmd);
      },
    };

    const engine = new SmrExecutionEngine({
      replicas: [goodReplica, divergingReplica],
      maxRetries: 2,
      baseBackoffMs: 2,
    });

    const outcome = await engine.replicateCommand({
      commandId: 'cmd-diverge-retry',
      sequence: 2,
      op: 'ADD',
      key: 'score:bob',
      value: 25,
    });

    assert.equal(outcome.deterministic, true);
    assert.equal(outcome.attemptsUsed, 2);
    assert.ok(engine.getMetricsSnapshot().determinismMismatchesTotal >= 1);
  });

  it('opens circuit breaker and pushes failed commands to Dead Letter Queue after retries', async () => {
    const failingReplica = {
      nodeId: 'replica-down',
      applyCommand() {
        throw new Error('network partition');
      },
    };

    const engine = new SmrExecutionEngine({
      replicas: [failingReplica],
      maxRetries: 1,
      baseBackoffMs: 1,
      failureThreshold: 1,
      cooldownMs: 500,
    });

    await assert.rejects(async () => {
      await engine.replicateCommand({
        commandId: 'cmd-fail-1',
        sequence: 3,
        op: 'SET',
        key: 'k',
        value: 1,
      });
    }, /sent to DLQ/);

    assert.equal(engine.getCircuitState(), 'OPEN');
    assert.equal(engine.getDeadLetterQueue().length, 1);

    await assert.rejects(async () => {
      await engine.replicateCommand({
        commandId: 'cmd-fail-2',
        sequence: 4,
        op: 'SET',
        key: 'k',
        value: 2,
      });
    }, /Circuit breaker OPEN/);
  });

  it('executes 10,000 iterations with P99 latency under 10ms', async () => {
    const r1 = createDeterministicReplica('bench-r1');
    const engine = new SmrExecutionEngine({
      replicas: [r1],
      maxRetries: 0,
    });

    const latenciesMs = [];
    const iterations = 10_000;

    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      await engine.replicateCommand({
        commandId: `bench-${i}`,
        sequence: i + 1,
        op: 'ADD',
        key: 'arena-counter',
        value: 1,
      });
      latenciesMs.push(performance.now() - t0);
    }

    latenciesMs.sort((a, b) => a - b);
    const p99Index = Math.floor(latenciesMs.length * 0.99);
    const p99Ms = latenciesMs[p99Index];

    assert.equal(engine.getMetricsSnapshot().commandsCommittedTotal, iterations);
    assert.ok(p99Ms < 10, `Expected P99 < 10ms, got ${p99Ms}ms`);
  });
});
