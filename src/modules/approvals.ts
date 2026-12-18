import { randomUUID } from 'node:crypto';
import type { Context } from '../core/types.js';
import type { Store } from '../core/store.js';
import { errors } from '../core/errors.js';
import { recordAudit } from '../core/audit.js';
import { notifyEmployee, notifyPermission } from '../core/notify.js';

export interface ApprovalInput {
  type: string;
  requester: string;
  requesterType: 'AI agent' | 'Workflow' | 'Employee';
  requesterId?: string;
  action: string;
  resource: string;
  reason: string;
  risk?: 'Low' | 'Medium' | 'High';
  proposed?: Record<string, unknown>[];
  [key: string]: unknown;
}

/** Result of carrying out an approved request. */
export type ApprovalHandler = (ctx: Context, approval: Record<string, unknown>, decision: 'approve' | 'reject', note: string) => Promise<string>;

/** Insert a pending approval and alert everyone allowed to decide it (SRS 11.3). */
export async function createApproval(store: Store, ctx: Context, input: ApprovalInput): Promise<Record<string, unknown>> {
  const id = `APR-${randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`;
  const approval = await store.insert('approvals', {
    ...input,
    id,
    kind: input.type,
    op: input.action,
    record: input.resource,
    status: 'Pending',
    risk: input.risk || 'Medium',
    when: new Date().toISOString(),
    approvalReference: id
  }, ctx);
  await notifyPermission(store, ctx, 'agents:approve', {
    title: `${input.type} needs approval`,
    body: input.action.slice(0, 140),
    type: 'approval',
    go: '#/agents/approvals'
  }, input.requesterType === 'Employee' ? String(input.requesterId || '') : '');
  return approval;
}

/**
 * Decides approvals and carries out the approved operation through the module
 * that owns it. Each approval type registers its handler, so an approval is
 * never marked "Approved" without the action actually running.
 */
export class ApprovalsModule {
  private handlers = new Map<string, ApprovalHandler>();

  constructor(private store: Store) {}

  register(type: string, handler: ApprovalHandler): void {
    this.handlers.set(type, handler);
  }

  async decide(ctx: Context, approvalId: string, decision: 'approve' | 'reject', note = ''): Promise<Record<string, unknown>> {
    const approval = await this.store.get<Record<string, unknown>>('approvals', approvalId, ctx);
    if (!approval) throw errors.notFound('Approval not found');
    if (approval.status !== 'Pending') throw errors.conflict('Approval has already been decided');
    if (approval.requesterType === 'Employee' && approval.requesterId === ctx.employeeId && ctx.role !== 'owner') {
      throw errors.forbidden('Someone other than the requester must decide this approval');
    }
    if (decision === 'reject' && !note.trim()) throw errors.badRequest('Give a reason when rejecting a request');

    const handler = this.handlers.get(String(approval.type));
    let executionResult = decision === 'approve' ? 'Approved' : 'Not executed';
    const status: 'Approved' | 'Rejected' = decision === 'approve' ? 'Approved' : 'Rejected';
    if (handler) {
      try {
        executionResult = await this.store.transaction(() => handler(ctx, approval, decision, note));
      } catch (error) {
        // The approval stays pending so a person can fix the cause and decide again.
        const message = error instanceof Error ? error.message.replace(/^[A-Z_]+:/, '') : String(error);
        throw errors.conflict(`The approved action could not be completed: ${message}`);
      }
    }
    const updated = await this.store.update('approvals', approvalId, {
      status,
      reviewedBy: ctx.employeeId,
      reviewer: ctx.employeeId,
      decidedAt: new Date().toISOString(),
      decided: new Date().toISOString(),
      note,
      executionResult,
      result: executionResult
    }, ctx);
    await recordAudit(this.store, ctx, {
      actorId: ctx.employeeId,
      actorType: 'Employee',
      action: `${decision === 'approve' ? 'Approved' : 'Rejected'} ${String(approval.type).toLowerCase()}`,
      resource: String(approval.resource || approvalId),
      result: 'Success',
      approvalId,
      meta: { note, executionResult }
    });
    if (approval.requesterType === 'Employee' && approval.requesterId) {
      await notifyEmployee(this.store, ctx, String(approval.requesterId), {
        title: `Your request was ${status.toLowerCase()}`,
        body: `${String(approval.action || approval.type)}${note ? `: ${note}` : ''}`.slice(0, 160),
        type: 'approval',
        go: '#/agents/approvals'
      });
    }
    return updated!;
  }
}
