import { randomUUID } from 'node:crypto';
import {
  LifecycleEventSchema,
  type LifecycleEvent,
  type LifecycleEventType,
} from '@hro-kit/schemas';
import type { CheckpointStore, TelemetrySink } from './interfaces.js';

export type LifecycleEventInput = Omit<
  LifecycleEvent,
  'schemaVersion' | 'id' | 'timestamp'
> & {
  id?: string;
  timestamp?: string;
};

export type LifecycleEventListener = (event: LifecycleEvent) => void;

/**
 * Typed in-process event dispatcher fanning out schema-validated SEI-ready
 * `LifecycleEvent`s to all registered `TelemetrySink` adapters and subscribers.
 */
export class LifecycleEventBus {
  private readonly sinks: TelemetrySink[];
  private readonly listeners = new Set<LifecycleEventListener>();

  constructor(sinks: readonly TelemetrySink[] = []) {
    this.sinks = [...sinks];
  }

  registerSink(sink: TelemetrySink): void {
    this.sinks.push(sink);
  }

  subscribe(listener: LifecycleEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async emit(input: LifecycleEventInput): Promise<LifecycleEvent> {
    const event = LifecycleEventSchema.parse({
      ...input,
      schemaVersion: '2',
      id: input.id ?? `evt-${randomUUID().slice(0, 8)}`,
      timestamp: input.timestamp ?? new Date().toISOString(),
    });

    for (const listener of this.listeners) {
      listener(event);
    }

    for (const sink of this.sinks) {
      await sink.emit(event);
    }

    return event;
  }

  async flush(): Promise<void> {
    for (const sink of this.sinks) {
      if (sink.flush) {
        await sink.flush();
      }
    }
  }
}

/**
 * Default first-party `TelemetrySink` persisting every structured `LifecycleEvent`
 * into the run's immutable append-only `audit-log.jsonl` via `CheckpointStore`.
 */
export class AuditJsonlTelemetrySink implements TelemetrySink {
  readonly id = 'audit-jsonl';

  constructor(private readonly checkpointStore: CheckpointStore) {}

  async emit(event: LifecycleEvent): Promise<void> {
    await this.checkpointStore.appendAuditRecord(event.runId, event);
  }
}

/**
 * In-process `TelemetrySink` collecting SEI-ready `LifecycleEvent`s in memory
 * for programmatic SDK consumers, evaluation harnesses, and analytics bridges.
 */
export class InMemoryTelemetrySink implements TelemetrySink {
  readonly id = 'in-memory';
  readonly events: LifecycleEvent[] = [];

  emit(event: LifecycleEvent): void {
    this.events.push(event);
  }

  byType(type: LifecycleEventType): LifecycleEvent[] {
    return this.events.filter((e) => e.type === type);
  }

  byRun(runId: string): LifecycleEvent[] {
    return this.events.filter((e) => e.runId === runId);
  }

  clear(): void {
    this.events.length = 0;
  }
}
