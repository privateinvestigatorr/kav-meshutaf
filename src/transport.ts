import { setTimeout as delay } from 'node:timers/promises';
import type { Logger } from 'pino';
import { claimOutgoing, finishOutgoing, type OutboxItem } from './inbox.js';

export type Phase = 'connecting' | 'scan' | 'connected' | 'reconnecting' | 'blocked';
export type LinkProblem = 'different_account' | 'link_rejected' | 'session_replaced';
export type HistoryPhase = 'idle' | 'waiting' | 'receiving' | 'received';

export class LinkStatus {
  phase: Phase = 'connecting';
  problem?: LinkProblem;
  qr?: string;
  private qrVersion = 0;
  private history: { phase: HistoryPhase; progress: number | null } = { phase: 'idle', progress: null };

  constructor(readonly mode: 'whatsapp' | 'demo', private linked: boolean, private readonly change: () => void) {}

  get snapshot() {
    return { mode: this.mode, phase: this.phase, linked: this.linked,
      problem: this.problem ?? null, qrVersion: this.qr ? this.qrVersion : null, history: this.history };
  }

  historySync(phase: HistoryPhase, progress: number | null = null) {
    if (this.history.phase === phase && this.history.progress === progress) return;
    this.history = { phase, progress };
    this.change();
  }

  update(phase: Phase, options: { qr?: string; problem?: LinkProblem; linked?: boolean } = {}) {
    this.phase = phase;
    if (options.qr !== this.qr) this.qrVersion++;
    this.qr = options.qr;
    this.problem = options.problem;
    this.linked = options.linked ?? this.linked;
    this.change();
  }
}

export interface Transport {
  start(): Promise<void>;
  stop(): Promise<void>;
  isOnline(): boolean;
  nextId(): string;
  send(message: OutboxItem): Promise<Buffer | undefined>;
  requestHistory?(chatId: string): Promise<void>;
}

export async function retryDatabase<T>(run: () => Promise<T>, signal: AbortSignal, log: Logger): Promise<T> {
  for (let wait = 250; ; wait = Math.min(wait * 2, 5000)) {
    signal.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      const message = error instanceof Error ? error.message : '';
      if (!/^(08|40|53|57P)/.test(code) && !['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', '57014'].includes(code) &&
          !/connection terminated|timeout exceeded when trying to connect/i.test(message)) throw error;
      if (wait === 250) log.warn({ code }, 'Database operation will be retried');
      await delay(wait, undefined, { signal });
    }
  }
}

export class Outbox {
  private active?: Promise<void>;
  private wakeAgain = false;
  private paused = false;
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly transport: Transport, private readonly change: () => void,
    private readonly signal: AbortSignal, private readonly log: Logger) {
    this.timer = setInterval(() => this.wake(), 3500).unref();
  }

  wake() {
    if (this.paused || this.signal.aborted || !this.transport.isOnline()) return;
    if (this.active) {
      this.wakeAgain = true;
      return;
    }
    this.active = this.drain().catch(error => {
      if (!this.signal.aborted) this.log.error({ code: error?.code }, 'Could not process the outbound queue');
    }).finally(() => {
      this.active = undefined;
      if (this.wakeAgain) {
        this.wakeAgain = false;
        this.wake();
      }
    });
  }

  async stop() {
    this.paused = true;
    clearInterval(this.timer);
    await this.active;
  }

  private async drain() {
    while (!this.paused && this.transport.isOnline()) {
      const item = await retryDatabase(claimOutgoing, this.signal, this.log);
      if (!item) return;
      if (this.paused || !this.transport.isOnline()) {
        await retryDatabase(() => finishOutgoing(item.id, 'queued'), this.signal, this.log);
        this.change();
        return;
      }
      let result: 'sent' | 'uncertain' = 'sent';
      let payload: Buffer | undefined;
      try {
        payload = await this.transport.send(item);
      } catch {
        // A write to WhatsApp and a PostgreSQL commit cannot be atomic.
        // A receipt or device echo can still resolve this attempt.
        result = 'uncertain';
        this.log.warn({ messageId: item.id }, 'WhatsApp send result is uncertain');
      }
      await retryDatabase(() => finishOutgoing(item.id, result, payload), this.signal, this.log);
      this.change();
    }
  }
}
