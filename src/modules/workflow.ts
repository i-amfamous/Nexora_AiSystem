import { randomUUID } from 'node:crypto';
import type { Context } from '../core/types.js';
import type { Store } from '../core/store.js';
import type { JobQueue } from '../core/queue.js';
import { bus } from '../core/events.js';
import { recordAudit } from '../core/audit.js';
import { errors } from '../core/errors.js';
import { addDays, displayDate, todayIn } from '../core/dates.js';
import { leastBusyEmployee, notifyEmployee, notifyPermission, systemContext } from '../core/notify.js';
import type { AIOrchestrator } from '../core/ai/orchestrator.js';
import { createApproval } from './approvals.js';
import type { CommunicationModule } from './communication.js';

export interface BusinessEvent {
  type: string;
  businessId: string;
  payload: Record<string, unknown>;
  occurredAt: string;
  eventId: string;
}

export interface ConditionResult {
  field: string;
  operator: string;
  expected: unknown;
  actual: unknown;
  passed: boolean;
}

/** Actions that always stop for a person, whatever the workflow setting (FR-10.9). */
const SENSITIVE_ACTIONS = new Set(['refund', 'change_permission', 'delete_record', 'update_finance']);

/** Fields a workflow may change with update_record. Everything else goes through its module. */
const UPDATABLE: Record<string, string[]> = {
  tasks: ['status', 'priority', 'who'],
  conversations: ['category', 'priority', 'status'],
  leads: ['stage', 'next'],
  customers: ['tags']
};

function numeric(value: unknown): number {
  if (typeof value === 'number') return value;
  return Number(String(value ?? '').replace(/[^0-9.-]/g, ''));
}

function truthy(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  const text = String(value ?? '').trim().toLowerCase();
  if (/^(true|yes|verified|verified by provider)$/.test(text)) return true;
  if (/^(false|no|unverified|not verified|manual)$/.test(text)) return false;
  return null;
}

/**
 * Evaluate workflow conditions against an event payload. Comparisons ignore case,
 * amounts may be written with currency symbols ("GHS 20,000") and yes/no values
 * match boolean fields. The dry-run endpoint uses the same function.
 */
export function evaluateConditions(conditions: Record<string, unknown>[], payload: Record<string, unknown>): ConditionResult[] {
  return conditions.filter((condition) => condition && condition.field).map((condition) => {
    const field = String(condition.field || '');
    const operator = String(condition.operator || 'equals');
    const expected = condition.value !== undefined ? condition.value : condition.expected;
    const actual = payload[field];
    let passed: boolean;
    const actualBool = typeof actual === 'boolean' ? actual : null;
    const expectedBool = truthy(expected);
    const equal = actualBool !== null && expectedBool !== null
      ? actualBool === expectedBool
      : String(actual ?? '').trim().toLowerCase() === String(expected ?? '').trim().toLowerCase();
    if (operator === 'equals') passed = equal;
    else if (operator === 'notEquals') passed = !equal;
    else if (operator === 'greaterThan') passed = Number.isFinite(numeric(actual)) && numeric(actual) > numeric(expected);
    else if (operator === 'lessThan') passed = Number.isFinite(numeric(actual)) && numeric(actual) < numeric(expected);
    else if (operator === 'contains') passed = String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase());
    else passed = false;
    return { field, operator, expected: expected === undefined ? null : expected, actual: actual === undefined ? null : actual, passed };
  });
}

/** Default instruction for an agent started by a workflow, built from the event. */
function agentPrompt(eventType: string, payload: Record<string, unknown>, agentId: string): string {
  if (eventType === 'stock.threshold') return `Stock is low for ${String(payload.name || payload.productId || 'a product')} (${String(payload.quantity)} left, threshold ${String(payload.threshold)}). Prepare a purchase request to restock.`;
  if (eventType === 'invoice.overdue') return `Invoice ${String(payload.invoiceId)} is overdue with a balance of ${String(payload.balance)}. Summarise the outstanding balance and overdue invoices.`;
  if (eventType === 'task.deadline') return `Task ${String(payload.title || payload.taskId)} reached its deadline. Summarise overdue tasks.`;
  if (agentId === 'inventory') return 'Review low stock and prepare a purchase request if restocking is needed.';
  if (agentId === 'finance') return 'Summarise outstanding invoice balances and overdue invoices.';
  if (agentId === 'ops') return 'Summarise open and overdue tasks.';
  return `A ${eventType} event occurred. Summarise what needs attention.`;
}

export class WorkflowModule {
  private communication: CommunicationModule | null = null;
  private readonly listener = (event: BusinessEvent) => { void this.handleEvent(event).catch(() => undefined); };

  constructor(private store: Store, private queue: JobQueue, private ai: AIOrchestrator) {
    bus.on('business-event', this.listener);
    this.queue.register('execute_workflow', (payload, ctx, jobId) => this.execute(payload, ctx, jobId));
  }

  dispose(): void {
    bus.off('business-event', this.listener);
  }

  useCommunication(communication: CommunicationModule): void {
    this.communication = communication;
  }

  private async triggersFor(ctx: Context, workflow: Record<string, unknown>): Promise<string[]> {
    const triggers = await this.store.list<Record<string, unknown>>('workflowTriggers', (t) => t.workflowId === workflow.id, ctx);
    const keys = triggers.map((trigger) => String(trigger.trigger || ''));
    if (workflow.triggerKey) keys.push(String(workflow.triggerKey));
    return keys.filter(Boolean);
  }

  async handleEvent(event: BusinessEvent): Promise<number> {
    const ctx = await systemContext(this.store, event.businessId, 'workflow engine');
    if (!ctx) return 0;
    const workflows = await this.store.list<Record<string, unknown>>('workflows', (w) => w.active === true, ctx);
    let queued = 0;
    for (const workflow of workflows) {
      // Never let a workflow trigger itself through an event it caused.
      if (event.payload.workflowId === workflow.id) continue;
      if (!(await this.triggersFor(ctx, workflow)).includes(event.type)) continue;
      if (!this.conditionsMet(workflow, event.payload)) continue;
      await this.queue.enqueue(ctx, {
        type: 'execute_workflow',
        ctx,
        payload: {
          businessId: event.businessId,
          workflowId: workflow.id,
          eventId: event.eventId,
          eventType: event.type,
          event: event.payload
        },
        idempotencyKey: `workflow:${String(workflow.id)}:${event.eventId}`
      });
      queued++;
    }
    return queued;
  }

  conditionsMet(workflow: Record<string, unknown>, payload: Record<string, unknown>): boolean {
    const conditions = Array.isArray(workflow.conditions) ? workflow.conditions as Record<string, unknown>[] : [];
    return evaluateConditions(conditions, payload).every((result) => result.passed);
  }

  private async execute(payload: Record<string, unknown>, ctx: Context | undefined, jobId: string): Promise<void> {
    const businessId = String(payload.businessId || ctx?.businessId || '');
    const context = ctx || await systemContext(this.store, businessId, 'workflow engine');
    if (!context) throw new Error('Unable to resolve workflow tenant context');
    const workflowId = String(payload.workflowId || '');
    const workflow = await this.store.get<Record<string, unknown>>('workflows', workflowId, context);
    if (!workflow) return;
    const manual = payload.eventType === 'manual.test' || Boolean(payload.retryOf);
    if (workflow.active !== true && !manual) return;
    const started = Date.now();
    const executionId = `wfe_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const actions = Array.isArray(workflow.actions) ? workflow.actions as Record<string, unknown>[] : [];
    const eventPayload = (payload.event && typeof payload.event === 'object' ? payload.event : {}) as Record<string, unknown>;
    const sensitive = actions.some((action) => SENSITIVE_ACTIONS.has(String(action.type)));
    let status = 'Success';
    let approvalId: string | undefined;
    let results: Record<string, unknown>[] = [];

    if (sensitive || workflow.approval === true) {
      const approval = await createApproval(this.store, context, {
        type: 'Workflow action',
        requester: String(workflow.name || workflowId),
        requesterType: 'Workflow',
        requesterId: workflowId,
        action: `Run "${String(workflow.name || workflowId)}": ${actions.map((a) => String(a.title || a.type)).join(', then ')}`,
        resource: workflowId,
        reason: sensitive ? 'The workflow contains a sensitive action that needs human approval.' : 'This workflow is set to stop for approval before acting.',
        risk: sensitive ? 'High' : 'Medium',
        proposed: actions,
        event: eventPayload,
        eventType: String(payload.eventType || ''),
        executionId
      });
      approvalId = String(approval.id);
      status = 'Awaiting approval';
    } else {
      results = await this.applyActions(context, workflowId, executionId, actions, String(payload.eventType || ''), eventPayload);
      if (results.some((result) => result.error)) status = 'Failed';
    }
    await this.recordExecution(context, workflow, {
      executionId, jobId, status, results, approvalId,
      trigger: String(payload.eventType || 'scheduled'),
      event: eventPayload,
      retryOf: payload.retryOf ? String(payload.retryOf) : null,
      durationMs: Date.now() - started
    });
  }

  private async applyActions(ctx: Context, workflowId: string, executionId: string, actions: Record<string, unknown>[], eventType: string, eventPayload: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const results: Record<string, unknown>[] = [];
    for (const action of actions) {
      try {
        results.push(await this.applyAction(ctx, action, eventType, eventPayload, workflowId, executionId));
      } catch (error) {
        results.push({ action: action.type, title: action.title, error: error instanceof Error ? error.message.replace(/^[A-Z_]+:/, '') : String(error) });
      }
    }
    return results;
  }

  private async recordExecution(ctx: Context, workflow: Record<string, unknown>, input: {
    executionId: string; jobId: string; status: string; results: Record<string, unknown>[]; approvalId?: string;
    trigger: string; event: Record<string, unknown>; retryOf: string | null; durationMs: number;
  }): Promise<void> {
    const workflowId = String(workflow.id);
    const errorsText = input.results.map((r) => r.error).filter(Boolean).join('; ');
    const detail = input.status === 'Failed' ? errorsText
      : input.status === 'Awaiting approval' ? `Waiting for approval ${String(input.approvalId)}`
        : input.results.map((r) => String(r.summary || r.action)).join('; ') || 'No actions';
    await this.store.insert('workflowExecutions', {
      id: input.executionId,
      workflowId,
      wf: workflowId,
      trigger: input.trigger,
      when: new Date().toISOString(),
      result: input.status,
      duration: `${(input.durationMs / 1000).toFixed(1)} s`,
      dur: `${(input.durationMs / 1000).toFixed(1)} s`,
      detail,
      jobId: input.jobId,
      approvalId: input.approvalId || null,
      event: input.event,
      retryOf: input.retryOf,
      results: input.results
    }, ctx);
    await this.updateStats(ctx, workflowId);
    await recordAudit(this.store, ctx, {
      actorId: String(workflow.name || workflowId),
      actorType: 'Workflow',
      action: 'Executed workflow',
      resource: workflowId,
      result: input.status === 'Failed' ? 'Failed' : input.status === 'Awaiting approval' ? 'Awaiting approval' : 'Success',
      approvalId: input.approvalId,
      meta: { executionId: input.executionId, jobId: input.jobId }
    });
    if (input.status === 'Failed') {
      await notifyPermission(this.store, ctx, 'workflows:update', {
        title: `Workflow failed: ${String(workflow.name || workflowId)}`,
        body: errorsText.slice(0, 160),
        type: 'workflow',
        go: '#/automation/history'
      });
    }
  }

  private async updateStats(ctx: Context, workflowId: string): Promise<void> {
    const executions = await this.store.list<Record<string, unknown>>('workflowExecutions', (e) => e.workflowId === workflowId, ctx);
    const finished = executions.filter((e) => e.result !== 'Awaiting approval');
    const latest = executions.map((e) => String(e.when || e.createdAt || '')).sort().pop();
    await this.store.update('workflows', workflowId, {
      runs: finished.length,
      ok: finished.filter((e) => e.result === 'Success').length,
      last: latest ? `${displayDate(latest.slice(0, 10))}, ${latest.slice(11, 16)}` : 'Never'
    }, ctx);
  }

  /** Approvals handler: run (or skip) the actions a workflow paused on. */
  async applyApproval(ctx: Context, approval: Record<string, unknown>, decision: 'approve' | 'reject'): Promise<string> {
    const workflowId = String(approval.resource || approval.requesterId || '');
    const executionId = String(approval.executionId || '');
    const workflow = await this.store.get<Record<string, unknown>>('workflows', workflowId, ctx);
    if (!workflow) throw errors.notFound('The workflow for this approval no longer exists');
    const execution = executionId ? await this.store.get<Record<string, unknown>>('workflowExecutions', executionId, ctx) : null;
    if (decision === 'reject') {
      if (execution) await this.store.update('workflowExecutions', executionId, { result: 'Rejected', detail: 'Rejected by a person' }, ctx);
      await this.updateStats(ctx, workflowId);
      return 'Workflow actions were not run';
    }
    const actions = Array.isArray(approval.proposed) ? approval.proposed as Record<string, unknown>[] : [];
    const event = (approval.event && typeof approval.event === 'object' ? approval.event : {}) as Record<string, unknown>;
    const results = await this.applyActions(ctx, workflowId, executionId, actions.filter((a) => !SENSITIVE_ACTIONS.has(String(a.type))), String(approval.eventType || ''), event);
    const skipped = actions.filter((a) => SENSITIVE_ACTIONS.has(String(a.type))).map((a) => String(a.type));
    const failed = results.filter((r) => r.error);
    const detail = [...results.map((r) => String(r.error || r.summary || r.action)), ...skipped.map((type) => `${type} must be done in its own module`)].join('; ');
    if (execution) await this.store.update('workflowExecutions', executionId, { result: failed.length ? 'Failed' : 'Success', detail, results }, ctx);
    await this.updateStats(ctx, workflowId);
    if (failed.length) throw new Error(failed.map((r) => r.error).join('; '));
    return detail || 'Workflow actions completed';
  }

  /** Resolve who an action is for: a named employee, a role-based target or the event's own person. */
  private async target(ctx: Context, action: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
    const target = String(action.target || '');
    if (target === 'owner') {
      return String((await this.store.find<Record<string, unknown>>('employees', (e) => e.role === 'owner' && e.status === 'active', ctx))?.id || ctx.employeeId);
    }
    if (target === 'manager') {
      const department = String(action.department || payload.department || '');
      const managers = await this.store.list<Record<string, unknown>>('employees', (e) => e.role === 'manager' && e.status === 'active' && (!department || e.dept === department), ctx);
      if (managers[0]) return String(managers[0].id);
      return String((await this.store.find<Record<string, unknown>>('employees', (e) => e.role === 'owner', ctx))?.id || ctx.employeeId);
    }
    if (target === 'account_owner') {
      const customerId = String(payload.customerId || '');
      const customer = customerId ? await this.store.get<Record<string, unknown>>('customers', customerId, ctx) : null;
      if (customer?.owner) return String(customer.owner);
    }
    if (target === 'assignee' && payload.who) return String(payload.who);
    const who = String(action.who || '');
    if (who) {
      const employee = await this.store.get<Record<string, unknown>>('employees', who, ctx);
      if (employee?.status === 'active') return who;
    }
    return String((await this.store.find<Record<string, unknown>>('employees', (e) => e.role === 'owner', ctx))?.id || ctx.employeeId);
  }

  private describe(eventType: string, payload: Record<string, unknown>): string {
    const ref = payload.orderId || payload.invoiceId || payload.taskId || payload.productId || payload.customerId || payload.conversationId || '';
    return ref ? `${eventType.replace(/[._]/g, ' ')} (${String(ref)})` : eventType.replace(/[._]/g, ' ');
  }

  private async applyAction(ctx: Context, action: Record<string, unknown>, eventType: string, payload: Record<string, unknown>, workflowId: string, executionId: string): Promise<Record<string, unknown>> {
    const type = String(action.type || '');
    const label = String(action.title || type);
    if (type === 'create_task') {
      const who = await this.target(ctx, action, payload);
      const business = await this.store.get<Record<string, unknown>>('businesses', ctx.businessId, ctx);
      const dueDate = addDays(todayIn(String(business?.timezone || 'UTC')), Number(action.dueInDays ?? 1));
      const task = await this.store.insert('tasks', {
        title: String(action.taskTitle || `${label}: ${this.describe(eventType, payload)}`),
        desc: String(action.body || ''),
        who,
        due: displayDate(dueDate),
        dueDate,
        priority: String(action.priority || 'Normal'),
        prio: Number(action.prio || 2),
        status: 'To do',
        overdue: false,
        workflowId,
        executionId,
        fromAgent: 'Workflow'
      }, ctx);
      if (who !== ctx.employeeId) await notifyEmployee(this.store, ctx, who, { title: 'New task assigned to you', body: String(task.title), type: 'task', go: '#/tasks' });
      return { action: type, id: task.id, summary: `Task ${String(task.id)} created` };
    }
    if (type === 'assign_conversation') {
      const conversationId = String(payload.conversationId || action.conversationId || '');
      if (!conversationId) throw new Error('No conversation is associated with this event');
      const department = String(action.department || '');
      const who = action.who && !department ? await this.target(ctx, action, payload) : await leastBusyEmployee(this.store, ctx, 'inbox:respond', department);
      if (!who) throw new Error('Nobody who can reply to conversations is available');
      await this.store.update('conversations', conversationId, { assignee: who, mode: 'human' }, ctx);
      if (this.communication) await this.communication.event(ctx, conversationId, `Workflow assigned the conversation to ${String((await this.store.get<Record<string, unknown>>('employees', who, ctx))?.name || who)}`);
      await notifyEmployee(this.store, ctx, who, { title: 'Conversation assigned to you', body: label, type: 'message', go: `#/inbox/${conversationId}` });
      return { action: type, conversationId, summary: `Conversation assigned` };
    }
    if (type === 'notify') {
      const who = await this.target(ctx, action, payload);
      await notifyEmployee(this.store, ctx, who, {
        title: String(action.notificationTitle || label),
        body: String(action.body && action.body !== label ? action.body : this.describe(eventType, payload)),
        type: 'workflow',
        go: String(action.go || '#/automation')
      });
      return { action: type, summary: 'Notification sent' };
    }
    if (type === 'trigger_agent') {
      const agentId = String(action.agentId || 'support');
      const result = await this.ai.run(ctx, agentId, {
        prompt: String(action.prompt || agentPrompt(eventType, payload, agentId)),
        reason: `Workflow ${workflowId}`,
        conversationId: payload.conversationId ? String(payload.conversationId) : undefined,
        customerId: payload.customerId ? String(payload.customerId) : undefined,
        productId: payload.productId ? String(payload.productId) : undefined,
        orderId: payload.orderId ? String(payload.orderId) : undefined
      });
      return { action: type, executionId: result.id, approvalId: result.approvalId || null, summary: result.approvalId ? `Agent prepared ${result.approvalId} for approval` : `Agent ${agentId} ran` };
    }
    if (type === 'prepare_approval') {
      const approval = await createApproval(this.store, ctx, {
        type: 'Workflow review',
        requester: String((await this.store.get<Record<string, unknown>>('workflows', workflowId, ctx))?.name || workflowId),
        requesterType: 'Workflow',
        requesterId: workflowId,
        action: `Review ${this.describe(eventType, payload)}`,
        resource: String(payload.orderId || payload.invoiceId || payload.productId || payload.customerId || workflowId),
        reason: String(action.body || label),
        risk: 'Medium'
      });
      return { action: type, approvalId: approval.id, summary: `Approval ${String(approval.id)} requested` };
    }
    if (type === 'send_message') {
      if (!this.communication) throw new Error('Messaging is not available');
      let conversationId = String(payload.conversationId || '');
      if (!conversationId && payload.customerId) {
        const conversations = await this.store.list<Record<string, unknown>>('conversations', (c) => c.customer === payload.customerId && c.status !== 'Resolved', ctx);
        conversationId = String(conversations.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]?.id || '');
      }
      if (!conversationId) throw new Error('There is no open conversation with this customer to message');
      const text = String(action.message || action.body || '').trim();
      if (!text || text === label) throw new Error('Write the message this workflow should send');
      await this.communication.reply(ctx, conversationId, text, undefined, { workflowId, template: action.template ? String(action.template) : undefined });
      return { action: type, conversationId, summary: 'Message sent' };
    }
    if (type === 'update_record') {
      const collection = String(action.collection || '');
      const id = String(action.id || payload[`${collection.replace(/s$/, '')}Id`] || '');
      const allowed = UPDATABLE[collection];
      if (!allowed) throw new Error(`Workflows cannot update ${collection || 'that record'}`);
      if (!id) throw new Error('update_record needs the record to update');
      const patch = (action.patch || {}) as Record<string, unknown>;
      const blocked = Object.keys(patch).filter((key) => !allowed.includes(key));
      if (blocked.length) throw new Error(`Workflows cannot change ${blocked.join(', ')} on ${collection}`);
      const updated = await this.store.update(collection as Parameters<Store['update']>[0], id, patch, ctx);
      if (!updated) throw new Error(`${collection} ${id} was not found`);
      return { action: type, collection, id, summary: `${collection} ${id} updated` };
    }
    throw new Error(`Unsupported workflow action: ${type}`);
  }

  async schedule(ctx: Context, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const workflowId = String(input.workflowId || '');
    const workflow = await this.store.get<Record<string, unknown>>('workflows', workflowId, ctx);
    if (!workflow) throw errors.notFound('Workflow not found');
    const runAt = input.runAt ? new Date(String(input.runAt)) : new Date();
    if (Number.isNaN(runAt.getTime())) throw errors.badRequest('runAt must be a valid date and time');
    return this.queue.enqueue(ctx, {
      type: 'execute_workflow',
      ctx,
      payload: { businessId: ctx.businessId, workflowId, eventType: 'scheduled', event: input.payload || {} },
      runAt: runAt.toISOString(),
      idempotencyKey: input.idempotencyKey ? String(input.idempotencyKey) : undefined
    });
  }

  /** Called by the scheduler once a day for workflows triggered by "Scheduled event: daily 08:00". */
  async runScheduled(ctx: Context, dayKey: string): Promise<number> {
    const workflows = await this.store.list<Record<string, unknown>>('workflows', (w) => w.active === true, ctx);
    let queued = 0;
    for (const workflow of workflows) {
      if (!(await this.triggersFor(ctx, workflow)).includes('scheduled.daily')) continue;
      await this.queue.enqueue(ctx, {
        type: 'execute_workflow',
        ctx,
        payload: { businessId: ctx.businessId, workflowId: workflow.id, eventType: 'scheduled.daily', event: { date: dayKey } },
        idempotencyKey: `workflow:${String(workflow.id)}:daily:${dayKey}`
      });
      queued++;
    }
    return queued;
  }
}
