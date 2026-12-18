import type { Context } from './types.js';
import type { Store } from './store.js';
import { hasPermission, type Permission } from './rbac.js';

export interface NotificationInput {
  title: string;
  body: string;
  type: string;
  go: string;
}

/** Send one in-app/desktop notification to a specific employee. */
export async function notifyEmployee(store: Store, ctx: Context, employeeId: string, input: NotificationInput): Promise<void> {
  if (!employeeId) return;
  await store.insert('notifications', { ...input, unread: true, recipientId: employeeId, channels: ['inApp', 'desktop'] }, ctx);
}

/**
 * Notify every active employee whose role holds a permission, for example all
 * people who can approve purchase requests. Falls back to the owner so an
 * alert is never silently dropped.
 */
export async function notifyPermission(store: Store, ctx: Context, permission: Permission, input: NotificationInput, exceptEmployeeId = ''): Promise<string[]> {
  const employees = await store.list<Record<string, unknown>>('employees', (employee) => employee.status === 'active', ctx);
  const recipients: string[] = [];
  for (const employee of employees) {
    const id = String(employee.id);
    if (id === exceptEmployeeId) continue;
    const employeeCtx: Context = { ...ctx, employeeId: id, role: String(employee.role), userId: `u_${id}` };
    if (await hasPermission(employeeCtx, permission, store)) recipients.push(id);
  }
  if (!recipients.length) {
    const owner = employees.find((employee) => employee.role === 'owner');
    if (owner && String(owner.id) !== exceptEmployeeId) recipients.push(String(owner.id));
  }
  for (const id of recipients) await notifyEmployee(store, ctx, id, input);
  return recipients;
}

/** Next human-readable identifier such as ORD-10484, based on the highest existing number. */
export async function nextSequence(store: Store, ctx: Context, collection: Parameters<Store['list']>[0], prefix: string, start: number): Promise<string> {
  const records = await store.list<Record<string, unknown>>(collection, undefined, ctx);
  let highest = start - 1;
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);
  for (const record of records) {
    const match = pattern.exec(String(record.id));
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  let candidate = highest + 1;
  while (await store.get(collection, `${prefix}-${String(candidate).padStart(String(start).length, '0')}`, ctx)) candidate++;
  return `${prefix}-${String(candidate).padStart(String(start).length, '0')}`;
}

/** Resolve a display name for audit trails and records. */
export async function employeeName(store: Store, ctx: Context, employeeId: string): Promise<string> {
  const employee = await store.get<Record<string, unknown>>('employees', employeeId, ctx);
  return String(employee?.name || employeeId);
}

/**
 * Context used by background work (workflows, AI auto-replies, the scheduler).
 * It acts for the workspace with the owner's tenant scope; every record it
 * writes is still attributed to the agent or workflow in the audit trail.
 */
export async function systemContext(store: Store, businessId: string, label: string): Promise<Context | undefined> {
  const owner = await store.find<Record<string, unknown>>('employees', (employee) => employee.businessId === businessId && employee.role === 'owner');
  if (!owner) return undefined;
  return {
    userId: `u_${String(owner.id)}`,
    employeeId: String(owner.id),
    businessId,
    role: 'owner',
    sessionId: `system_${label}`,
    ip: 'system',
    userAgent: `Nexora ${label}`
  };
}

/** The active employee with the fewest open conversations, preferring a department. */
export async function leastBusyEmployee(store: Store, ctx: Context, permission: Permission, preferDepartment = ''): Promise<string> {
  const employees = await store.list<Record<string, unknown>>('employees', (employee) => employee.status === 'active', ctx);
  const conversations = await store.list<Record<string, unknown>>('conversations', (c) => c.status !== 'Resolved' && Boolean(c.assignee), ctx);
  const candidates: { id: string; load: number; preferred: boolean }[] = [];
  for (const employee of employees) {
    const id = String(employee.id);
    const employeeCtx: Context = { ...ctx, employeeId: id, role: String(employee.role), userId: `u_${id}` };
    if (!(await hasPermission(employeeCtx, permission, store))) continue;
    candidates.push({ id, load: conversations.filter((c) => c.assignee === id).length, preferred: Boolean(preferDepartment) && employee.dept === preferDepartment });
  }
  candidates.sort((a, b) => Number(b.preferred) - Number(a.preferred) || a.load - b.load);
  return candidates[0]?.id || '';
}
