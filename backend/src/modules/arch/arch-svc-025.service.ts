import crypto from 'node:crypto';

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface ReplicatedCommand {
  commandId: string;
  sequence: number;
  op: 'SET' | 'ADD' | 'DELETE';
  key: string;
  value?: number;
  idempotencyKey?: string;
}

export interface NodeExecutionReport {
  nodeId: string;
  sequence: number;
  stateDigest: string;
  accepted: boolean;
  latencyMs: number;
  errorMessage?: string;
}

export interface DeadLetterRecord {
  command: ReplicatedCommand;
  reason: string;
  attempts: number;
  failedAt: string;
}

export interface TelemetrySpanRecord {
  traceId: string;
  spanId: string;
  name: string;
  attributes: Record<string, string | number | boolean>;
  durationMs: number;
}

export interface PrometheusCounterSnapshot {
  commandsSubmittedTotal: number;
  commandsCommittedTotal: number;
  commandsFailedDlqTotal: number;
  determinismMismatchesTotal: number;
  retriesTotal: number;
}

export interface StructuredLogEntry {
  level: 'INFO' | 'WARN' | 'ERROR';
  event: string;
  timestamp: string;
  details: Record<string, string | number | boolean>;
}

export interface ReplicaNodeHandler {
  nodeId: string;
  applyCommand: (
    command: ReplicatedCommand,
  ) => Promise<{ stateDigest: string }> | { stateDigest: string };
}

export interface SmrReplicationOutcome {
  commandId: string;
  sequence: number;
  deterministic: boolean;
  committedDigest: string;
  nodeReports: NodeExecutionReport[];
  attemptsUsed: number;
  circuitState: CircuitBreakerState;
}

export interface SmrEngineOptions {
  nodeId?: string;
  replicas: readonly ReplicaNodeHandler[];
  maxRetries?: number;
  baseBackoffMs?: number;
  failureThreshold?: number;
  cooldownMs?: number;
}

export function computeDeterministicStateDigest(
  stateMap: ReadonlyMap<string, number>,
  lastSequence: number,
): string {
  const entries = Array.from(stateMap.entries()).sort(([a], [b]) => a.localeCompare(b));
  const payload = JSON.stringify({ lastSequence, entries });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export class SmrExecutionEngine {
  readonly nodeId: string;
  private readonly replicas: readonly ReplicaNodeHandler[];
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  private state = new Map<string, number>();
  private readonly seenCommandIds = new Set<string>();
  private readonly deadLetterQueue: DeadLetterRecord[] = [];
  private readonly spans: TelemetrySpanRecord[] = [];
  private readonly logs: StructuredLogEntry[] = [];

  private lastCommittedSequence = -1;
  private consecutiveFailures = 0;
  private circuitState: CircuitBreakerState = 'CLOSED';
  private circuitOpenedAtMs = 0;

  private commandsSubmittedTotal = 0;
  private commandsCommittedTotal = 0;
  private commandsFailedDlqTotal = 0;
  private determinismMismatchesTotal = 0;
  private retriesTotal = 0;

  constructor(options: SmrEngineOptions) {
    this.nodeId = options.nodeId ?? 'smr-leader-0';
    this.replicas = options.replicas;
    this.maxRetries = Math.max(0, options.maxRetries ?? 3);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 5);
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(10, options.cooldownMs ?? 100);
  }

  private logStructured(
    level: StructuredLogEntry['level'],
    event: string,
    details: Record<string, string | number | boolean>,
  ): void {
    this.logs.push({
      level,
      event,
      timestamp: new Date().toISOString(),
      details,
    });
  }

  private refreshCircuitState(nowMs: number): void {
    if (this.circuitState === 'OPEN' && nowMs - this.circuitOpenedAtMs >= this.cooldownMs) {
      this.circuitState = 'HALF_OPEN';
      this.logStructured('INFO', 'smr_circuit_half_open', { nodeId: this.nodeId });
    }
  }

  private recordFailureAndTripCircuit(nowMs: number): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.circuitState = 'OPEN';
      this.circuitOpenedAtMs = nowMs;
      this.logStructured('WARN', 'smr_circuit_opened', {
        nodeId: this.nodeId,
        consecutiveFailures: this.consecutiveFailures,
      });
    }
  }

  private computeBackoffMs(attemptIndex: number): number {
    const expDelay = this.baseBackoffMs * Math.pow(2, attemptIndex);
    return Math.min(250, expDelay);
  }

  private async sleepMs(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  private applyCommandToMap(
    targetState: Map<string, number>,
    prevSeq: number,
    command: ReplicatedCommand,
  ): { nextState: Map<string, number>; nextSeq: number; digest: string } {
    const nextState = new Map(targetState);
    if (command.op === 'SET') {
      nextState.set(command.key, command.value ?? 0);
    } else if (command.op === 'ADD') {
      const current = nextState.get(command.key) ?? 0;
      nextState.set(command.key, current + (command.value ?? 0));
    } else if (command.op === 'DELETE') {
      nextState.delete(command.key);
    }
    const nextSeq = Math.max(prevSeq, command.sequence);
    return {
      nextState,
      nextSeq,
      digest: computeDeterministicStateDigest(nextState, nextSeq),
    };
  }

  async replicateCommand(command: ReplicatedCommand): Promise<SmrReplicationOutcome> {
    const startNs = process.hrtime.bigint();
    const nowMs = Date.now();
    this.commandsSubmittedTotal += 1;

    this.refreshCircuitState(nowMs);

    const traceId = crypto.randomBytes(8).toString('hex');
    const spanId = crypto.randomBytes(4).toString('hex');

    if (this.circuitState === 'OPEN') {
      this.commandsFailedDlqTotal += 1;
      const reason = 'Circuit breaker OPEN; rejecting replication command';
      this.deadLetterQueue.push({
        command,
        reason,
        attempts: 0,
        failedAt: new Date().toISOString(),
      });
      this.logStructured('ERROR', 'smr_command_dlq_circuit_open', {
        commandId: command.commandId,
        sequence: command.sequence,
      });
      throw new Error(reason);
    }

    if (this.seenCommandIds.has(command.commandId)) {
      const existingDigest = computeDeterministicStateDigest(this.state, this.lastCommittedSequence);
      return {
        commandId: command.commandId,
        sequence: command.sequence,
        deterministic: true,
        committedDigest: existingDigest,
        nodeReports: [],
        attemptsUsed: 0,
        circuitState: this.circuitState,
      };
    }

    let lastErrorMessage = 'Unknown replication failure';
    let attemptsUsed = 0;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      attemptsUsed = attempt + 1;
      try {
        const candidate = this.applyCommandToMap(this.state, this.lastCommittedSequence, command);
        const nodeReports: NodeExecutionReport[] = [];

        for (const replica of this.replicas) {
          const rStart = performance.now();
          const replicaOut = await replica.applyCommand(command);
          const rLatency = Number((performance.now() - rStart).toFixed(3));
          nodeReports.push({
            nodeId: replica.nodeId,
            sequence: command.sequence,
            stateDigest: replicaOut.stateDigest,
            accepted: true,
            latencyMs: rLatency,
          });
        }

        const digests = nodeReports.map((r) => r.stateDigest);
        const allReplicasAgree =
          digests.length > 0 && digests.every((d) => d === digests[0]);
        const matchesLocalOrQuorum =
          allReplicasAgree && (digests[0] === candidate.digest || this.replicas.length === 1);

        if (!allReplicasAgree || !matchesLocalOrQuorum) {
          this.determinismMismatchesTotal += 1;
          this.logStructured('ERROR', 'smr_determinism_mismatch', {
            commandId: command.commandId,
            sequence: command.sequence,
            localDigest: candidate.digest,
          });
          throw new Error(
            `Non-deterministic state digest detected across replicas for command ${command.commandId}`,
          );
        }

        this.state = candidate.nextState;
        this.lastCommittedSequence = candidate.nextSeq;
        this.seenCommandIds.add(command.commandId);
        this.commandsCommittedTotal += 1;
        this.consecutiveFailures = 0;
        if (this.circuitState === 'HALF_OPEN') {
          this.circuitState = 'CLOSED';
        }

        const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(3));
        this.spans.push({
          traceId,
          spanId,
          name: 'smr.replicate_command',
          attributes: {
            commandId: command.commandId,
            sequence: command.sequence,
            deterministic: true,
            replicaCount: nodeReports.length,
          },
          durationMs,
        });

        this.logStructured('INFO', 'smr_command_committed', {
          commandId: command.commandId,
          sequence: command.sequence,
          durationMs,
        });

        return {
          commandId: command.commandId,
          sequence: command.sequence,
          deterministic: true,
          committedDigest: candidate.digest,
          nodeReports,
          attemptsUsed,
          circuitState: this.circuitState,
        };
      } catch (err: unknown) {
        lastErrorMessage = err instanceof Error ? err.message : String(err);
        if (attempt < this.maxRetries) {
          this.retriesTotal += 1;
          const delay = this.computeBackoffMs(attempt);
          this.logStructured('WARN', 'smr_command_retry', {
            commandId: command.commandId,
            attempt: attempt + 1,
            delayMs: delay,
            error: lastErrorMessage,
          });
          await this.sleepMs(delay);
        }
      }
    }

    this.recordFailureAndTripCircuit(Date.now());
    this.commandsFailedDlqTotal += 1;
    this.deadLetterQueue.push({
      command,
      reason: lastErrorMessage,
      attempts: attemptsUsed,
      failedAt: new Date().toISOString(),
    });

    const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(3));
    this.spans.push({
      traceId,
      spanId,
      name: 'smr.replicate_command.failed',
      attributes: {
        commandId: command.commandId,
        sequence: command.sequence,
        deterministic: false,
        attemptsUsed,
      },
      durationMs,
    });

    this.logStructured('ERROR', 'smr_command_moved_to_dlq', {
      commandId: command.commandId,
      attemptsUsed,
      reason: lastErrorMessage,
    });

    throw new Error(`Command ${command.commandId} sent to DLQ after ${attemptsUsed} attempts: ${lastErrorMessage}`);
  }

  getMetricsSnapshot(): PrometheusCounterSnapshot {
    return {
      commandsSubmittedTotal: this.commandsSubmittedTotal,
      commandsCommittedTotal: this.commandsCommittedTotal,
      commandsFailedDlqTotal: this.commandsFailedDlqTotal,
      determinismMismatchesTotal: this.determinismMismatchesTotal,
      retriesTotal: this.retriesTotal,
    };
  }

  getDeadLetterQueue(): readonly DeadLetterRecord[] {
    return this.deadLetterQueue;
  }

  getSpans(): readonly TelemetrySpanRecord[] {
    return this.spans;
  }

  getLogs(): readonly StructuredLogEntry[] {
    return this.logs;
  }

  getCircuitState(): CircuitBreakerState {
    return this.circuitState;
  }
}
