import type { Response } from 'express';
import type { WebSession } from './accounts.js';

export class Events {
  private readonly subscribers = new Map<Response, WebSession>();
  private readonly timer = setInterval(() => this.heartbeat(), 18_000).unref();

  subscribe(response: Response, session: WebSession) {
    const existing = [...this.subscribers.values()].filter(item => item.token === session.token).length;
    if (this.subscribers.size >= 500 || existing >= 10) {
      response.status(503).json({ error: 'stream_limit' });
      return;
    }
    response.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no', 'Connection': 'keep-alive' });
    response.flushHeaders();
    this.subscribers.set(response, session);
    response.on('close', () => this.subscribers.delete(response));
    response.write('retry: 1800\nevent: ready\ndata: {}\n\n');
  }

  publish(kind: 'inbox' | 'link', userId?: string) {
    for (const [response, session] of this.subscribers) {
      if (userId && session.user.id !== userId) continue;
      this.write(response, `event: ${kind}\ndata: {}\n\n`);
    }
  }

  logout(token: string) {
    for (const [response, session] of this.subscribers) {
      if (session.token === token) this.end(response);
    }
  }

  stop() {
    clearInterval(this.timer);
    for (const response of this.subscribers.keys()) this.end(response);
  }

  private heartbeat() {
    for (const [response, session] of this.subscribers) {
      if (session.expiresAt.getTime() <= Date.now()) this.end(response);
      else this.write(response, ': heartbeat\n\n');
    }
  }

  private write(response: Response, message: string) {
    if (response.destroyed || !response.write(message)) this.end(response);
  }

  private end(response: Response) {
    this.subscribers.delete(response);
    response.end();
  }
}
