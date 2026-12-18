import { randomUUID } from 'node:crypto';
import type { Context, BaseRecord } from '../core/types.js';
import type { Store } from '../core/store.js';
import type { JobQueue } from '../core/queue.js';
import { errors } from '../core/errors.js';
import { recordAudit } from '../core/audit.js';
import { getAdapter, type NormalizedInbound } from '../core/webhooks.js';
import type { StorageService } from '../core/storage.js';
import { bus } from '../core/events.js';
import { notifyEmployee, notifyPermission } from '../core/notify.js';

export const CONVERSATION_STATUSES = ['Open', 'Pending', 'Resolved'];
const PRIORITY_NAMES: Record<string, number> = { low: 1, normal: 2, medium: 2, high: 3, urgent: 4 };
/** WhatsApp only allows free-form business replies within 24 hours of the customer's last message. */
const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_MESSAGE_LENGTH = 4096;

/** Priorities are stored as 1 (low) to 4 (urgent). */
export function normalisePriority(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 4) return numeric;
  const named = PRIORITY_NAMES[String(value).toLowerCase()];
  return named || null;
}

/** Providers send times as epoch seconds, epoch milliseconds or ISO strings. Store ISO. */
function providerTime(value: unknown): string {
  const text = String(value ?? '').trim();
  if (/^\d{10}$/.test(text)) return new Date(Number(text) * 1000).toISOString();
  if (/^\d{13}$/.test(text)) return new Date(Number(text)).toISOString();
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

function messageTime(message: Record<string, unknown>): number {
  const value = Date.parse(String(message.at || ''));
  return Number.isNaN(value) ? Date.parse(String(message.createdAt || '')) : value;
}

export class CommunicationModule {
  constructor(
    private store: Store,
    private queue: JobQueue,
    readonly storage: StorageService
  ) {}

  async ingest(ctx: Context, inbound: NormalizedInbound, eventId: string): Promise<Record<string, unknown>> {
    const existingMessage = await this.store.find<Record<string, unknown>>(
      'messages',
      (m) => m.externalId === inbound.externalId && m.channel === inbound.channel,
      ctx
    );
    if (existingMessage) return existingMessage;

    let customer = await this.store.find<Record<string, unknown>>(
      'customers',
      (c) => String(c.phone).replace(/\s/g, '') === inbound.customerIdentifier.replace(/\s/g, ''),
      ctx
    );
    if (!customer && inbound.customerIdentifier) {
      customer = await this.store.insert('customers', {
        id: `c_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
        name: inbound.customerName || `New ${inbound.channel} contact`,
        phone: inbound.customerIdentifier,
        email: '',
        city: '',
        tags: ['New'],
        value: 0,
        orders: 0,
        since: new Date().toLocaleDateString('en-GB', { month: 'short', year: 'numeric' }),
        owner: ctx.employeeId,
        last: 'Just now'
      }, ctx);
      await this.store.insert('customerIdentifiers', {
        id: `ci_${customer.id}_${inbound.channel}`,
        customerId: customer.id,
        type: inbound.channel,
        value: inbound.customerIdentifier
      }, ctx);
    }

    let conversation = await this.store.find<Record<string, unknown>>(
      'conversations',
      (c) => c.customer === customer?.id && c.channel === inbound.channel && c.status !== 'Resolved',
      ctx
    );
    if (!conversation) {
      conversation = await this.store.insert('conversations', {
        id: `v${randomUUID().replace(/-/g, '').slice(0, 5)}`,
        customer: customer?.id || '',
        channel: inbound.channel,
        status: 'Open',
        priority: 2,
        category: 'General',
        mode: 'ai',
        unread: true,
        assignee: null,
        teamId: null,
        last: 'Just now'
      }, ctx);
      await this.store.insert('conversationAssignments', {
        id: `asg_${conversation.id}`,
        conversationId: conversation.id,
        employeeId: null,
        teamId: null
      }, ctx);
    }

    const message = await this.store.insert('messages', {
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      conversationId: conversation.id,
      customerId: customer?.id || null,
      channel: inbound.channel,
      externalId: inbound.externalId,
      direction: 'in',
      dir: 'in',
      from: inbound.customerIdentifier,
      text: inbound.text,
      at: providerTime(inbound.timestamp),
      status: 'Delivered',
      deliveryStatus: inbound.status || 'received',
      webhookEventId: eventId,
      raw: inbound.raw
    }, ctx);

    for (const attachment of inbound.attachments) {
      if (attachment.data) {
        const record = await this.storage.put(ctx, {
          name: attachment.name,
          mimeType: attachment.mimeType || 'application/octet-stream',
          data: Buffer.from(attachment.data, 'base64'),
          conversationId: String(conversation.id),
          customerId: customer ? String(customer.id) : undefined
        });
        await this.store.insert('messageAttachments', {
          id: `att_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
          conversationId: conversation.id,
          messageId: message.id,
          name: attachment.name,
          fileId: record.id
        }, ctx);
      } else {
        await this.store.insert('messageAttachments', {
          id: `att_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
          conversationId: conversation.id,
          messageId: message.id,
          name: attachment.name,
          url: attachment.url || ''
        }, ctx);
      }
    }

    await this.store.update('conversations', String(conversation.id), { unread: true, last: 'Just now', lastInboundAt: message.at }, ctx);
    // People are alerted when a person owns the conversation. While an AI agent
    // handles it, the agent replies and only escalations reach the team.
    const alert = { title: `New ${inbound.channel} message`, body: inbound.text.slice(0, 140), type: 'message', go: `#/inbox/${conversation.id}` };
    if (conversation.assignee) await notifyEmployee(this.store, ctx, String(conversation.assignee), alert);
    else if (conversation.mode === 'human') await notifyPermission(this.store, ctx, 'inbox:respond', alert);
    await recordAudit(storeSafe(this.store), ctx, {
      actorId: `integration:${inbound.channel}`,
      actorType: 'Integration',
      action: 'Received channel message',
      resource: String(message.id),
      result: 'Success'
    });
    bus.emit('business-event', {
      type: 'message.received',
      businessId: ctx.businessId,
      payload: { messageId: message.id, conversationId: conversation.id, channel: inbound.channel, category: conversation.category },
      occurredAt: new Date().toISOString(),
      eventId
    });
    return message;
  }

  /** Where a reply for this conversation is delivered: phone for messaging apps, email for email. */
  async recipient(ctx: Context, conversation: Record<string, unknown>): Promise<string> {
    const customer = await this.store.get<Record<string, unknown>>('customers', String(conversation.customer || ''), ctx);
    const channel = String(conversation.channel || '');
    if (!customer) return '';
    if (channel === 'email') return String(customer.email || '');
    if (channel === 'webchat') return String(customer.webchatSession || customer.id);
    const identifier = await this.store.find<Record<string, unknown>>('customerIdentifiers', (i) => i.customerId === customer.id && i.type === channel, ctx);
    return String(identifier?.value || customer.phone || '');
  }

  /** Website chat is built in; every other channel needs its integration connected. */
  async channelReady(ctx: Context, channel: string): Promise<boolean> {
    if (channel === 'webchat') return true;
    const integration = await this.store.get<Record<string, unknown>>('integrations', channel, ctx);
    return integration?.status === 'connected';
  }

  /** Record a visible timeline event (takeover, hand-back, escalation) in the conversation. */
  async event(ctx: Context, conversationId: string, text: string): Promise<void> {
    await this.store.insert('messages', {
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      conversationId,
      dir: 'event',
      direction: 'event',
      text,
      at: new Date().toISOString(),
      status: 'Recorded',
      sentBy: ctx.employeeId
    }, ctx);
  }

  async reply(ctx: Context, conversationId: string, text: string, agentId?: string, options: { template?: string; workflowId?: string } = {}): Promise<Record<string, unknown>> {
    const body = String(text || '').trim();
    if (!body) throw errors.badRequest('Write a message before sending');
    if (body.length > MAX_MESSAGE_LENGTH) throw errors.badRequest(`Messages can be at most ${MAX_MESSAGE_LENGTH} characters`);
    const conversation = await this.store.get<Record<string, unknown>>('conversations', conversationId, ctx);
    if (!conversation) throw errors.notFound('Conversation not found');
    if (conversation.status === 'Resolved') throw errors.conflict('Conversation is resolved. Reopen it to reply.');
    if (conversation.mode === 'human' && agentId) throw errors.conflict('A person has taken over this conversation');
    const channel = String(conversation.channel || 'webchat');

    if (channel === 'whatsapp' && !options.template) {
      const inbound = await this.store.list<Record<string, unknown>>('messages', (m) => m.conversationId === conversationId && (m.dir === 'in' || m.direction === 'in'), ctx);
      const last = Math.max(0, ...inbound.map(messageTime).filter((value) => !Number.isNaN(value)));
      if (last && Date.now() - last > WHATSAPP_WINDOW_MS) {
        throw errors.conflict('WhatsApp only allows free-form replies within 24 hours of the customer\'s last message. Send an approved message template instead.', { templateRequired: true });
      }
    }

    // A person replying to a conversation the AI is handling takes it over, so the
    // agent never talks over them (FR-11 human takeover).
    if (!agentId && !options.workflowId && conversation.mode !== 'human') {
      await this.store.update('conversations', conversationId, { mode: 'human', assignee: conversation.assignee || ctx.employeeId }, ctx);
      const name = String((await this.store.get<Record<string, unknown>>('employees', ctx.employeeId, ctx))?.name || 'A team member');
      await this.event(ctx, conversationId, `${name} replied and took over from the AI agent`);
    }

    const to = await this.recipient(ctx, conversation);
    const ready = await this.channelReady(ctx, channel);
    const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const message = await this.store.insert('messages', {
      id: messageId,
      conversationId,
      customerId: conversation.customer || null,
      channel,
      direction: 'out',
      dir: 'out',
      text: body,
      to,
      template: options.template || null,
      at: new Date().toISOString(),
      status: ready ? 'Queued' : 'Waiting for channel',
      deliveryStatus: ready ? 'queued' : 'channel_disconnected',
      sentBy: agentId ? `agent:${agentId}` : options.workflowId ? `workflow:${options.workflowId}` : ctx.employeeId
    }, ctx);
    if (ready) {
      try {
        if (!to) throw new Error('The customer has no address for this channel');
        const result = await getAdapter(channel).send({ to, text: body, metadata: options.template ? { template: options.template } : undefined });
        await this.store.update('messages', messageId, {
          status: result.status === 'queued' ? 'Queued' : 'Sent',
          deliveryStatus: result.status,
          externalId: result.providerMessageId
        }, ctx);
      } catch (error) {
        await this.queue.enqueue(ctx, {
          type: 'deliver_message',
          payload: { messageId, conversationId, text: body, to, channel, businessId: ctx.businessId },
          ctx,
          idempotencyKey: `deliver:${messageId}`
        });
        await this.store.update('messages', messageId, { status: 'Retry scheduled', deliveryStatus: 'failed', lastError: error instanceof Error ? error.message : String(error) }, ctx);
      }
    }
    await this.store.update('conversations', conversationId, { unread: false, last: 'Just now', lastOutboundAt: new Date().toISOString(), draft: agentId ? conversation.draft : null }, ctx);
    await recordAudit(storeSafe(this.store), ctx, {
      actorId: agentId || options.workflowId || ctx.employeeId,
      actorType: agentId ? 'AI agent' : options.workflowId ? 'Workflow' : 'Employee',
      action: 'Sent conversation reply',
      resource: conversationId,
      result: ready ? 'Success' : 'Queued',
      meta: { channel, messageId, waitingForChannel: !ready }
    });
    return (await this.store.get<Record<string, unknown>>('messages', messageId, ctx)) || message;
  }

  /** Send messages that were held while a channel was disconnected. */
  async flushChannel(ctx: Context, channel: string): Promise<number> {
    const waiting = await this.store.list<Record<string, unknown>>('messages', (m) => m.channel === channel && m.deliveryStatus === 'channel_disconnected', ctx);
    for (const message of waiting) {
      await this.store.update('messages', String(message.id), { status: 'Queued', deliveryStatus: 'queued' }, ctx);
      await this.queue.enqueue(ctx, {
        type: 'deliver_message',
        payload: { messageId: message.id, conversationId: message.conversationId, text: message.text, to: message.to, channel, businessId: ctx.businessId },
        ctx,
        idempotencyKey: `deliver:${String(message.id)}:flush`
      });
    }
    return waiting.length;
  }

  async assign(ctx: Context, conversationId: string, employeeId: string | null, teamId: string | null = null): Promise<Record<string, unknown>> {
    const conversation = await this.store.get<Record<string, unknown>>('conversations', conversationId, ctx);
    if (!conversation) throw errors.notFound('Conversation not found');
    if (employeeId) {
      const employee = await this.store.get<Record<string, unknown>>('employees', employeeId, ctx);
      if (!employee) throw errors.notFound('Employee not found');
    }
    if (employeeId) {
      const employee = await this.store.get<Record<string, unknown>>('employees', employeeId, ctx);
      if (employee?.status !== 'active') throw errors.conflict('Assign the conversation to an active employee');
    }
    const updated = await this.store.update('conversations', conversationId, { assignee: employeeId, teamId, mode: employeeId ? 'human' : conversation.mode, escalated: employeeId ? false : conversation.escalated }, ctx);
    if (employeeId && conversation.mode !== 'human') {
      const actor = String((await this.store.get<Record<string, unknown>>('employees', ctx.employeeId, ctx))?.name || 'A team member');
      const target = employeeId === ctx.employeeId ? '' : ` and assigned it to ${String((await this.store.get<Record<string, unknown>>('employees', employeeId, ctx))?.name || employeeId)}`;
      await this.event(ctx, conversationId, `${actor} took over from the AI agent${target}`);
    }
    const assignment = await this.store.find<Record<string, unknown>>('conversationAssignments', (a) => a.conversationId === conversationId, ctx);
    if (assignment) await this.store.update('conversationAssignments', String(assignment.id), { employeeId, teamId }, ctx);
    await recordAudit(storeSafe(this.store), ctx, {
      actorId: ctx.employeeId,
      actorType: 'Employee',
      action: employeeId ? (conversation.mode !== 'human' ? 'Took over conversation from AI' : 'Assigned conversation') : 'Unassigned conversation',
      resource: conversationId,
      result: 'Success'
    });
    if (employeeId && employeeId !== ctx.employeeId) {
      await notifyEmployee(this.store, ctx, employeeId, { title: 'Conversation assigned to you', body: `A ${String(conversation.channel)} conversation needs your attention.`, type: 'message', go: `#/inbox/${conversationId}` });
    }
    return updated!;
  }

  async updateMetadata(ctx: Context, conversationId: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const current = await this.store.get<Record<string, unknown>>('conversations', conversationId, ctx);
    if (!current) throw errors.notFound('Conversation not found');
    const allowed: Record<string, unknown> = {};
    if (patch.status !== undefined) {
      if (!CONVERSATION_STATUSES.includes(String(patch.status))) throw errors.badRequest(`Status must be one of: ${CONVERSATION_STATUSES.join(', ')}`);
      allowed.status = patch.status;
      if (patch.status === 'Resolved') allowed.resolvedAt = new Date().toISOString();
    }
    const priorityInput = patch.priority ?? patch.prio;
    if (priorityInput !== undefined) {
      const priority = normalisePriority(priorityInput);
      if (!priority) throw errors.badRequest('Priority must be Low, Normal, High or Urgent');
      allowed.priority = priority;
    }
    const categoryInput = patch.category ?? patch.cat;
    if (categoryInput !== undefined) {
      const category = String(categoryInput).trim();
      if (!category || category.length > 60) throw errors.badRequest('Category must be between 1 and 60 characters');
      allowed.category = category;
    }
    if (patch.unread !== undefined) allowed.unread = Boolean(patch.unread);
    for (const key of ['subject', 'name']) {
      if (patch[key] === undefined) continue;
      const value = String(patch[key]).trim();
      if (value.length > 120) throw errors.badRequest(`${key} can be at most 120 characters`);
      allowed[key] = value;
    }
    if (patch.mode !== undefined) {
      if (patch.mode !== 'human' && patch.mode !== 'ai') throw errors.badRequest('Mode must be human or ai');
      if (patch.mode === 'ai' && current.mode !== 'ai') {
        const agents = await this.store.list<Record<string, unknown>>('agents', (a) => a.enabled === true && (a.id === 'support' || a.id === 'sales'), ctx);
        if (!agents.length) throw errors.conflict('Turn on the Customer Support or Sales agent before handing a conversation back to AI');
      }
      allowed.mode = patch.mode;
    }
    if (!Object.keys(allowed).length) throw errors.badRequest('Nothing to update');
    const record = await this.store.update('conversations', conversationId, allowed, ctx);
    if (!record) throw errors.notFound('Conversation not found');
    if (allowed.mode && allowed.mode !== current.mode) {
      const name = String((await this.store.get<Record<string, unknown>>('employees', ctx.employeeId, ctx))?.name || 'A team member');
      await this.event(ctx, conversationId, allowed.mode === 'ai' ? `${name} handed the conversation back to the AI agent` : `${name} took over from the AI agent`);
    }
    if (allowed.status && allowed.status !== current.status) {
      bus.emit('business-event', { type: 'conversation.status_changed', businessId: ctx.businessId, payload: { conversationId, status: allowed.status, channel: current.channel, category: current.category }, occurredAt: new Date().toISOString(), eventId: `conversation.status:${conversationId}:${Date.now()}` });
    }
    await recordAudit(storeSafe(this.store), ctx, {
      actorId: ctx.employeeId,
      actorType: 'Employee',
      action: 'Updated conversation',
      resource: conversationId,
      result: 'Success',
      meta: allowed
    });
    return record;
  }

  /** Keep an internal note linked to a conversation without sending anything to the customer. */
  async addNote(ctx: Context, conversationId: string, text: string): Promise<Record<string, unknown>> {
    const conversation = await this.store.get<Record<string, unknown>>('conversations', conversationId, ctx);
    if (!conversation) throw errors.notFound('Conversation not found');
    const note = await this.store.insert('conversationNotes', {
      id: `note_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      conversationId,
      text,
      authorId: ctx.employeeId,
      businessId: ctx.businessId,
      createdAt: new Date().toISOString()
    }, ctx);
    await recordAudit(this.store, ctx, {
      actorId: ctx.employeeId,
      actorType: 'Employee',
      action: 'Added conversation note',
      resource: conversationId,
      result: 'Success',
      meta: { noteId: note.id }
    });
    return note;
  }

  /** Persist or clear a conversation draft; a null value removes the draft. */
  async updateDraft(ctx: Context, conversationId: string, text: string | null): Promise<Record<string, unknown>> {
    const conversation = await this.store.get<Record<string, unknown>>('conversations', conversationId, ctx);
    if (!conversation) throw errors.notFound('Conversation not found');
    if (text !== null && typeof text !== 'string') throw errors.badRequest('Draft text must be a string or null');
    const updated = await this.store.update('conversations', conversationId, { draft: text }, ctx);
    await recordAudit(this.store, ctx, {
      actorId: ctx.employeeId,
      actorType: 'Employee',
      action: text === null ? 'Cleared conversation draft' : 'Updated conversation draft',
      resource: conversationId,
      result: 'Success'
    });
    return updated!;
  }

  async deliveryStatus(ctx: Context, channel: string, externalId: string, status: string): Promise<Record<string, unknown>[]> {
    const messages = await this.store.list<Record<string, unknown>>('messages', (m) => m.externalId === externalId && m.channel === channel, ctx);
    for (const message of messages) {
      await this.store.update('messages', String(message.id), { deliveryStatus: status, status: status === 'failed' ? 'Failed' : 'Delivered' }, ctx);
    }
    return messages;
  }
}

function storeSafe(store: Store): Store {
  return store;
}
