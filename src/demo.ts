import { randomUUID } from 'node:crypto';
import { bindAccount, ingest, type Identity, type OutboxItem, type ProviderMessage } from './inbox.js';
import { LinkStatus, type Transport } from './transport.js';

const owner: Identity = { jid: '12025550100@s.whatsapp.net', name: 'מספר ההדגמה' };
const noa: Identity = { jid: '12025550101@s.whatsapp.net', name: 'נועה לוי', namePriority: 3 };
const maya: Identity = { jid: '12025550102@s.whatsapp.net', name: 'מיה רום', namePriority: 3 };
const dan: Identity = { jid: '12025550103@s.whatsapp.net', name: 'דן אמיר', namePriority: 3 };
const group: Identity = { jid: '12025550100-1001@g.us', name: 'תיאום משלוחים', namePriority: 3 };

export class DemoTransport implements Transport {
  private pairing?: Promise<void>;
  private readonly receipts = new Set<NodeJS.Timeout>();

  constructor(private readonly link: LinkStatus, private readonly changed: () => void) {}

  async start() {
    if (this.link.snapshot.linked) await this.pair();
    else this.link.update('scan', { qr: `Team Inbox demo · ${randomUUID()}` });
  }

  isOnline() { return this.link.phase === 'connected'; }
  nextId() { return randomUUID(); }

  async stop() {
    this.link.update('reconnecting');
    for (const timer of this.receipts) clearTimeout(timer);
    await this.pairing;
  }

  pair() {
    if (this.isOnline()) return Promise.resolve();
    return this.pairing ??= this.seed().finally(() => { this.pairing = undefined; });
  }

  private async seed() {
    if (!await bindAccount(owner, 'demo')) throw new Error('This database is already linked to a different account');
    const now = Date.now();
    function fixture(id: string, chat: Identity, body: string, minutes: number, outgoing = false, sender?: Identity): ProviderMessage {
      return { chat, sender, providerId: `demo-${id}`, body, outgoing, kind: 'text', at: new Date(now - minutes * 60_000),
        delivery: outgoing ? 3 : 2, unread: !outgoing };
    }
    await ingest({ peers: [{ identity: owner }, { identity: dan, isChat: true }], messages: [
      fixture('noa-1', noa, 'היי, אפשר לתאם איסוף של ההזמנה היום?', 17),
      fixture('noa-2', noa, 'היי נועה! כן, אפשר להגיע עד 18:00.', 16, true),
      fixture('noa-3', noa, 'מעולה, אגיע לקראת חמש. תודה!', 12),
      fixture('group-1', group, 'שלושת המשלוחים הראשונים יצאו.', 35, false, maya),
      fixture('maya-1', maya, 'תודה על העדכון, קיבלתי את החשבונית.', 115),
    ] });
    this.link.update('connected', { linked: true });
    this.changed();
  }

  async inject(body: string, outgoing: boolean) {
    await ingest({ messages: [{ chat: noa, providerId: this.nextId(), body, outgoing, kind: 'text',
      at: new Date(), delivery: outgoing ? 1 : 2, unread: !outgoing }] });
    this.changed();
  }

  async send(message: OutboxItem) {
    for (const [ms, status] of [[380, 2], [950, 3]] as const) {
      const timer = setTimeout(() => {
        this.receipts.delete(timer);
        void ingest({ receipts: [{ chat: { jid: message.jid }, providerId: message.provider_id, delivery: status }] })
          .then(this.changed).catch(() => {});
      }, ms);
      this.receipts.add(timer);
    }
    return undefined;
  }
}
