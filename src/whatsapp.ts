import { makeWASocket, Browsers, DisconnectReason, WAMessageStatus, generateMessageIDV2, getContentType,
  jidNormalizedUser, normalizeMessageContent, proto, type BaileysEventMap, type Chat, type Contact,
  type ConnectionState, type GroupMetadata, type WAMessage, type WAMessageKey, type WASocket } from '@whiskeysockets/baileys';
import type { Logger } from 'pino';
import { InboxError, bindAccount, historyAnchor, ingest, sentPayload,
  type Batch, type Identity, type OutboxItem, type ProviderMessage } from './inbox.js';
import { clearAuth, openAuth } from './whatsapp-auth.js';
import { LinkStatus, retryDatabase, type LinkProblem, type Transport } from './transport.js';

const invalidText = /\0/g;
const historyType = proto.HistorySync.HistorySyncType;

export const whatsappHistoryOptions = {
  browser: Browsers.macOS('Desktop'),
  syncFullHistory: true,
  // Baileys 7.1.1 defaults to dropping FULL chunks even with syncFullHistory enabled.
  shouldSyncHistoryMessage: (_notification: proto.Message.IHistorySyncNotification) => true,
};
const contentKinds: Record<string, string> = {
  conversation: 'text', extendedTextMessage: 'text', imageMessage: 'image', videoMessage: 'video',
  ptvMessage: 'video', audioMessage: 'audio', documentMessage: 'document', stickerMessage: 'sticker',
  contactMessage: 'contact', contactsArrayMessage: 'contact', locationMessage: 'location', liveLocationMessage: 'location',
  pollCreationMessage: 'poll', pollCreationMessageV2: 'poll', pollCreationMessageV3: 'poll',
  reactionMessage: 'reaction', eventMessage: 'event',
};

function normalizeJid(value?: string | null) {
  const jid = jidNormalizedUser(value ?? '').replace(/@hosted$/, '@s.whatsapp.net').replace(/@hosted\.lid$/, '@lid');
  return /^[\w-]{1,100}@(s\.whatsapp\.net|lid|g\.us)$/.test(jid) ? jid : undefined;
}

function identity(raw?: string | null, alt?: string | null): Identity | undefined {
  const jid = normalizeJid(raw);
  const alternate = normalizeJid(alt);
  if (!jid) return alternate ? { jid: alternate } : undefined;
  const isPhoneLidPair = alternate && jid.endsWith('@s.whatsapp.net') && alternate.endsWith('@lid') ||
    alternate && jid.endsWith('@lid') && alternate.endsWith('@s.whatsapp.net');
  return { jid, alternate: isPhoneLidPair ? alternate : undefined };
}

function timestamp(value: unknown) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 && seconds < 4_102_444_800 ? new Date(seconds * 1000) : undefined;
}

function contact(value: Partial<Contact>) {
  const phone = value.phoneNumber && /^\+?\d+$/.test(value.phoneNumber)
    ? `${value.phoneNumber.replace(/^\+/, '')}@s.whatsapp.net` : value.phoneNumber;
  const id = identity(value.id, value.id === value.lid || value.id?.endsWith('@lid') ? phone : value.lid ?? phone)
    ?? identity(value.lid, phone);
  return id && { ...id, name: value.name || value.verifiedName || value.notify || value.username,
    namePriority: value.name || value.verifiedName ? 3 : 2 };
}

function providerId(value?: string | null) {
  return value && value.length <= 160 && !value.includes('\0') ? value : undefined;
}

function delivery(status?: number | null) {
  if (status == null || status < WAMessageStatus.SERVER_ACK) return 0;
  if (status >= WAMessageStatus.READ) return 3;
  return status === WAMessageStatus.DELIVERY_ACK ? 2 : 1;
}

export function normalizeProviderMessage(message: WAMessage, live: boolean): ProviderMessage | undefined {
  const key = message.key;
  const chat = identity(key.remoteJid, key.remoteJidAlt);
  const id = providerId(key.id);
  const content = normalizeMessageContent(message.message);
  const type = getContentType(content);
  if (!chat || !id || !content || !type || type === 'protocolMessage') return;
  const outgoing = Boolean(key.fromMe);
  const group = chat.jid.endsWith('@g.us');
  const sender = group && !outgoing ? identity(key.participant, key.participantAlt) : undefined;
  if (!outgoing) {
    const author = group ? sender : chat;
    if (author) author.name = message.pushName;
  }
  const body = content.conversation ?? content.extendedTextMessage?.text ?? content.imageMessage?.caption ??
    content.videoMessage?.caption ?? content.documentMessage?.caption ?? content.documentMessage?.fileName ??
    content.contactMessage?.displayName ?? content.contactsArrayMessage?.displayName ?? content.locationMessage?.name ??
    content.pollCreationMessage?.name ?? content.pollCreationMessageV2?.name ?? content.pollCreationMessageV3?.name ??
    content.reactionMessage?.text ?? content.eventMessage?.name ?? '';
  return { chat, sender, providerId: id, providerJid: chat.jid, outgoing, kind: contentKinds[type] ?? 'other',
    body: body.replace(invalidText, ''), at: timestamp(message.messageTimestamp) ?? new Date(),
    payload: message.message ? Buffer.from(proto.Message.encode(message.message).finish()) : undefined,
    delivery: Math.max(delivery(message.status), outgoing ? 1 : 2), unread: live && !outgoing };
}

function connectionCode(update: Partial<ConnectionState>) {
  return (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
}

interface SocketContext {
  socket: WASocket;
  auth: Awaited<ReturnType<typeof openAuth>>;
  saves: Promise<void>;
  unlisten: () => void;
  verified?: Promise<boolean>;
  online: boolean;
}

export class WhatsAppTransport implements Transport {
  private context?: SocketContext;
  private stopped = false;
  private opening?: Promise<void>;
  private retiring?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private retryCount = 0;
  private input = Promise.resolve();
  private historyRequests = new Map<string, number>();

  constructor(private readonly key: Buffer, private readonly link: LinkStatus, private readonly changed: () => void,
    private readonly signal: AbortSignal, private readonly log: Logger, private readonly fatal: (error: unknown) => void) {}

  async start() { await this.createSocket(); }
  isOnline() { return Boolean(this.context?.online && !this.stopped); }
  nextId() { return generateMessageIDV2(); }

  async send(item: OutboxItem) {
    const context = this.context;
    if (!context?.online || this.stopped) throw new Error('WhatsApp is offline');
    const result = await context.socket.sendMessage(item.jid, { text: item.body, linkPreview: null }, { messageId: item.provider_id });
    if (!result?.message || result.key.id !== item.provider_id) throw new Error('WhatsApp send returned no message');
    return Buffer.from(proto.Message.encode(result.message).finish());
  }

  async requestHistory(chatId: string) {
    const context = this.context;
    if (!context?.online || this.stopped) throw new InboxError(409, 'history_offline');
    const anchor = await historyAnchor(chatId);
    if (!anchor) throw new InboxError(409, 'history_anchor_unavailable');
    if (this.context !== context || !context.online) throw new InboxError(409, 'history_offline');
    const now = Date.now();
    for (const [id, expires] of this.historyRequests) if (expires <= now) this.historyRequests.delete(id);
    if (this.historyRequests.has(anchor.chat_id)) return;
    const expires = now + 20_000;
    this.historyRequests.set(anchor.chat_id, expires);
    try {
      await context.socket.fetchMessageHistory(50, {
        remoteJid: anchor.jid, id: anchor.provider_id, fromMe: anchor.outgoing,
      }, anchor.occurred_at.getTime());
    } catch {
      if (this.historyRequests.get(anchor.chat_id) === expires) this.historyRequests.delete(anchor.chat_id);
      throw new InboxError(502, 'history_provider_unavailable');
    }
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.opening;
    if (this.context) await this.closeSocket(this.context);
    await this.retiring;
    await this.input;
  }

  private createSocket() {
    const pending = this.openSocket().finally(() => { this.opening = undefined; });
    this.opening = pending;
    return pending;
  }

  private async openSocket() {
    const auth = await retryDatabase(() => openAuth(this.key), this.signal, this.log);
    if (this.stopped) return;
    const socket = makeWASocket({
      autoConnect: false,
      reconnect: false,
      auth: auth.state,
      ...whatsappHistoryOptions,
      markOnlineOnConnect: false,
      emitOwnEvents: false,
      connectTimeoutMs: 20_000,
      defaultQueryTimeoutMs: 18_000,
      logger: this.log.child({}, { level: 'silent' }),
      getMessage: async key => {
        if (!key.fromMe || !key.id) return undefined;
        const chat = identity(key.remoteJid, key.remoteJidAlt);
        if (!chat) return undefined;
        const found = await sentPayload([chat.jid, ...(chat.alternate ? [chat.alternate] : [])], key.id);
        if (found?.payload) return proto.Message.decode(found.payload);
        return found?.kind === 'text' ? { conversation: found.body } : undefined;
      },
    });
    const context: SocketContext = { socket, auth, online: false, saves: Promise.resolve(), unlisten: () => {} };
    this.context = context;
    socket.ev.on('creds.update', () => {
      const save = auth.saveCredentials();
      context.saves = context.saves.then(() => retryDatabase(save, this.signal, this.log));
      void context.saves.catch(error => this.fail(error));
    });
    socket.ev.on('connection.update', update => {
      if (this.context !== context || this.stopped) return;
      if (update.qr) this.link.update('scan', { qr: update.qr });
      if (update.isNewLogin) {
        this.link.historySync('waiting');
        this.link.update('connecting');
      }
      if (update.connection === 'open') void this.connected(context).catch(error => this.fail(error));
      if (update.connection === 'close') this.disconnected(context, connectionCode(update));
    });
    context.unlisten = socket.ev.process(events => {
      const batch = readEvents(events);
      const history = events['messaging-history.set'];
      const status = events['messaging-history.status'];
      if (history?.syncType === historyType.FULL) this.link.historySync('receiving', history.progress ?? null);
      if (batch.peers?.length || batch.messages?.length || batch.receipts?.length || history) this.submit(context, batch, history);
      if (status?.syncType === historyType.FULL) {
        void this.input.then(() => {
          if (this.context === context) this.link.historySync(status.status === 'complete' ? 'received' : 'waiting');
        });
      }
    });
    void socket.connect().catch(() => {
      if (this.context === context && !this.stopped) this.disconnected(context);
    });
  }

  private verify(context: SocketContext) {
    const owner = contact(context.auth.state.creds.me ?? {});
    if (!owner) return Promise.resolve(false);
    return context.verified ??= retryDatabase(() => bindAccount(owner, 'whatsapp'), this.signal, this.log);
  }

  private async connected(context: SocketContext) {
    const ok = await this.verify(context);
    if (this.context !== context || this.stopped) return;
    if (!ok) {
      this.disconnected(context, undefined, 'different_account');
      return;
    }
    this.retryCount = 0;
    context.online = true;
    this.link.update('connected', { linked: true });
    this.log.info('WhatsApp linked device is connected');
    void context.socket.groupFetchAllParticipating().then(groups => {
      if (this.context === context && !this.stopped) this.submit(context, { peers: groupPeers(Object.values(groups)) });
    }).catch(() => this.log.debug('The WhatsApp group list is temporarily unavailable'));
  }

  private submit(context: SocketContext, batch: Batch, history?: BaileysEventMap['messaging-history.set']) {
    this.input = this.input.then(async () => {
      if (!await this.verify(context)) return;
      // History sync can contain thousands of rows. Yield between transactions so team requests can run.
      for (const key of ['peers', 'messages', 'receipts'] as const) {
        const items = batch[key] ?? [];
        for (let start = 0; start < items.length; start += 100) {
          const part = { [key]: items.slice(start, start + 100) } as Batch;
          await retryDatabase(() => ingest(part), this.signal, this.log);
          this.changed();
        }
      }
      if (history) {
        this.log.info({ type: history.syncType, progress: history.progress, messages: history.messages.length },
          'Processed a WhatsApp history batch');
        if (this.context === context && history.syncType === historyType.FULL && history.progress === 100) {
          this.link.historySync('received');
        }
      }
    }).catch(error => this.fail(error));
  }

  private disconnected(context: SocketContext, code?: number, problem?: LinkProblem) {
    if (code === DisconnectReason.connectionReplaced) problem = 'session_replaced';
    if (code === DisconnectReason.forbidden || code === DisconnectReason.multideviceMismatch) problem = 'link_rejected';
    this.link.update(problem ? 'blocked' : 'reconnecting', { problem });
    this.log.info({ code }, 'WhatsApp linked device disconnected');
    this.retiring = this.closeSocket(context).then(async () => {
      if (code === DisconnectReason.loggedOut || problem === 'different_account') {
        await retryDatabase(clearAuth, this.signal, this.log);
      }
      if (this.stopped || problem) return;
      const wait = code === DisconnectReason.restartRequired ? 250 :
        Math.min(40_000, 900 * (2 ** Math.min(this.retryCount++, 6))) + Math.floor(Math.random() * 400);
      this.timer = setTimeout(() => { void this.createSocket().catch(error => this.fail(error)); }, wait);
    }).catch(error => this.fail(error));
  }

  private async closeSocket(context: SocketContext) {
    if (this.context === context) this.context = undefined;
    context.online = false;
    this.historyRequests.clear();
    await context.socket.destroy();
    context.unlisten();
    await context.saves;
    await context.auth.seal();
  }

  private fail(error: unknown) { if (!this.stopped && !this.signal.aborted) this.fatal(error); }
}

function groupPeers(groups: Partial<GroupMetadata>[]): NonNullable<Batch['peers']> {
  return groups.flatMap(group => {
    const peer = identity(group.id);
    return peer ? [{ identity: { ...peer, name: group.subject, namePriority: 3 }, isChat: true }] : [];
  });
}

function chatPeers(chats: Partial<Chat>[]): NonNullable<Batch['peers']> {
  return chats.flatMap(chat => {
    const peer = identity(chat.id);
    return peer ? [{ identity: { ...peer, name: chat.name || chat.displayName,
      namePriority: peer.jid.endsWith('@g.us') ? 3 : 2 }, isChat: true,
      at: timestamp(chat.conversationTimestamp) ?? timestamp(chat.lastMessageRecvTimestamp) }] : [];
  });
}

function readEvents(events: Partial<BaileysEventMap>): Batch {
  const peers: NonNullable<Batch['peers']> = [];
  const messages: ProviderMessage[] = [];
  const receipts: NonNullable<Batch['receipts']> = [];
  const history = events['messaging-history.set'];
  const mapping = events['lid-mapping.update'];
  for (const pair of [...(history?.lidPnMappings ?? []), ...(mapping ? [mapping] : [])]) {
    const peer = identity(pair.lid, pair.pn);
    if (peer) peers.push({ identity: peer });
  }
  for (const record of [...(history?.contacts ?? []), ...(events['contacts.upsert'] ?? []), ...(events['contacts.update'] ?? [])]) {
    const peer = contact(record);
    if (peer) peers.push({ identity: peer });
  }
  peers.push(...chatPeers(history?.chats ?? []), ...chatPeers(events['chats.upsert'] ?? []),
    ...chatPeers(events['chats.update'] ?? []), ...groupPeers(events['groups.upsert'] ?? []), ...groupPeers(events['groups.update'] ?? []));
  function append(list: WAMessage[], live: boolean) {
    for (const record of list) {
      const normalized = normalizeProviderMessage(record, live);
      if (normalized) messages.push(normalized);
    }
  }
  const upsert = events['messages.upsert'];
  append(history?.messages ?? [], false);
  append(upsert?.messages ?? [], upsert?.type === 'notify');
  function receipt(key: WAMessageKey, level: number) {
    if (!key.fromMe || level === 0) return;
    const chat = identity(key.remoteJid, key.remoteJidAlt);
    const id = providerId(key.id);
    if (chat && id) receipts.push({ chat, providerId: id, delivery: level });
  }
  for (const item of events['messages.update'] ?? []) receipt(item.key, delivery(item.update.status));
  for (const item of events['message-receipt.update'] ?? []) {
    receipt(item.key, item.receipt.readTimestamp || item.receipt.playedTimestamp ? 3 : item.receipt.receiptTimestamp ? 2 : 0);
  }
  return { peers, messages, receipts };
}
