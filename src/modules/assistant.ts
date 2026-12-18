import type { Context } from '../core/types.js';
import type { Store } from '../core/store.js';
import { bus } from '../core/events.js';
import { recordAudit } from '../core/audit.js';
import { leastBusyEmployee, notifyEmployee, notifyPermission, systemContext } from '../core/notify.js';
import { agentCanUseTool, categorise } from '../core/ai/tools.js';
import type { AIOrchestrator } from '../core/ai/orchestrator.js';
import type { CommunicationModule } from './communication.js';
import { logger } from '../core/logger.js';

/** Messages a predefined agent must hand to a person instead of answering (SRS 11.2). */
const SENSITIVE = /refund|money back|complain|complaint|not working|broken|damaged|faulty|cancel|manager|lawyer|scam|fraud|payment|paid|transfer|discount|credit|split|deposit|50%|instal?ment/i;

const HOLDING_REPLY = 'Thank you for your message. I have passed this to a member of our team, who will get back to you shortly.';

/**
 * Answers inbound customer messages on conversations that are in AI mode
 * (FR-04.9, FR-11). It respects human takeover, the agent's automation level and
 * tool permissions, and escalates anything sensitive or uncertain to a person.
 */
export class AssistantModule {
  private readonly listener = (event: { type: string; businessId: string; payload: Record<string, unknown> }) => {
    if (event.type !== 'message.received') return;
    void this.handle(event.businessId, String(event.payload.conversationId || ''), String(event.payload.messageId || ''))
      .catch((error) => logger.warn('AI auto-reply failed', { error: error instanceof Error ? error.message : String(error) }));
  };

  constructor(
    private store: Store,
    private ai: AIOrchestrator,
    private communication: CommunicationModule
  ) {
    bus.on('business-event', this.listener);
  }

  dispose(): void {
    bus.off('business-event', this.listener);
  }

  async handle(businessId: string, conversationId: string, messageId: string): Promise<string> {
    const ctx = await systemContext(this.store, businessId, 'assistant');
    if (!ctx) return 'skipped';
    const conversation = await this.store.get<Record<string, unknown>>('conversations', conversationId, ctx);
    if (!conversation || conversation.mode !== 'ai' || conversation.status === 'Resolved') return 'skipped';
    const message = await this.store.get<Record<string, unknown>>('messages', messageId, ctx);
    const text = String(message?.text || '').trim();
    if (!text) return 'skipped';

    const agents = await this.store.list<Record<string, unknown>>('agents', (agent) => agent.enabled === true && (agent.id === 'support' || agent.id === 'sales'), ctx);
    const agent = agents.find((a) => a.id === 'support') || agents[0];
    if (!agent) return this.escalate(ctx, conversation, null, 'No customer-facing AI agent is turned on');
    const agentId = String(agent.id);
    const agentCtx = { ...ctx, agentId, automationLevel: await this.ai.level(ctx, agentId) };
    if (conversation.agent !== agent.name) await this.store.update('conversations', conversationId, { agent: agent.name, agentId }, ctx);

    if ((!conversation.category || conversation.category === 'General') && await agentCanUseTool(this.store, agentCtx, 'categorise_conversation')) {
      const category = categorise(text);
      if (category) await this.store.update('conversations', conversationId, { category }, ctx);
    }
    if (SENSITIVE.test(text)) return this.escalate(ctx, conversation, agent, 'The message is about payments, refunds or a complaint, which need a person');

    const run = await this.ai.run(ctx, agentId, {
      prompt: text,
      conversationId,
      customerId: String(conversation.customer || ''),
      channel: conversation.channel,
      audience: 'customer',
      reason: `Inbound ${String(conversation.channel)} message`
    });
    if (run.status === 'Limit reached') return this.escalate(ctx, conversation, agent, 'The agent reached its daily limit', false);
    if (run.escalate || !run.response) return this.escalate(ctx, conversation, agent, 'The agent did not find authoritative records to answer', false);

    const order = run.approvalId ? ' I have prepared an order for you, and a colleague will confirm it shortly.' : '';
    const reply = `${run.response}${order}`;
    const canReply = await agentCanUseTool(this.store, agentCtx, 'reply_to_conversation');
    if (run.level === 'execute' && canReply) {
      await this.communication.reply(ctx, conversationId, reply, agentId);
      return 'replied';
    }
    // At "suggest" or "prepare" a person reviews the reply before it is sent.
    await this.store.update('conversations', conversationId, { draft: reply, draftBy: agentId, needsReview: true }, ctx);
    const alert = { title: `${String(agent.name)} prepared a reply`, body: reply.slice(0, 140), type: 'message', go: `#/inbox/${conversationId}` };
    if (conversation.assignee) await notifyEmployee(this.store, ctx, String(conversation.assignee), alert);
    else await notifyPermission(this.store, ctx, 'inbox:respond', alert);
    return 'drafted';
  }

  /** Hand the conversation to the least busy person who can reply, and tell the customer. */
  private async escalate(ctx: Context, conversation: Record<string, unknown>, agent: Record<string, unknown> | null, reason: string, recordExecution = true): Promise<string> {
    const conversationId = String(conversation.id);
    if (agent) {
      const agentCtx = { ...ctx, agentId: String(agent.id), automationLevel: await this.ai.level(ctx, String(agent.id)) };
      if (agentCtx.automationLevel === 'execute' && await agentCanUseTool(this.store, agentCtx, 'reply_to_conversation')) {
        await this.communication.reply(ctx, conversationId, HOLDING_REPLY, String(agent.id)).catch(() => undefined);
      }
    }
    const assignee = String(conversation.assignee || '') || await leastBusyEmployee(this.store, ctx, 'inbox:respond', 'd3');
    await this.store.update('conversations', conversationId, {
      mode: 'human',
      escalated: true,
      escalationReason: reason,
      assignee: assignee || null,
      priority: Math.max(3, Number(conversation.priority) || 0),
      unread: true
    }, ctx);
    await this.communication.event(ctx, conversationId, `${String(agent?.name || 'AI')} escalated to a person: ${reason}`);
    const alert = { title: 'Conversation escalated by AI', body: reason, type: 'message', go: `#/inbox/${conversationId}` };
    if (assignee) await notifyEmployee(this.store, ctx, assignee, alert);
    else await notifyPermission(this.store, ctx, 'inbox:respond', alert);
    await recordAudit(this.store, ctx, {
      actorId: String(agent?.id || 'assistant'),
      actorType: 'AI agent',
      action: 'Escalated conversation to a person',
      resource: conversationId,
      result: 'Success',
      meta: { reason, assignee }
    });
    if (agent && recordExecution) {
      await this.store.insert('agentExecutions', { agentId: agent.id, status: 'Escalated', escalated: true, prompt: reason, response: HOLDING_REPLY, conversationId, tools: [], toolResults: [] }, ctx);
    }
    if (agent) await this.ai.refreshStats(ctx, String(agent.id)).catch(() => undefined);
    return 'escalated';
  }
}
