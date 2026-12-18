import type { Store } from '../core/store.js';
import { bus } from '../core/events.js';
import { hourIn, todayIn } from '../core/dates.js';
import { notifyEmployee, systemContext } from '../core/notify.js';
import { logger } from '../core/logger.js';
import type { FinanceModule } from './commerce.js';
import type { WorkflowModule } from './workflow.js';

/** Hour (business time) at which "Scheduled event: daily 08:00" workflows run. */
const DAILY_HOUR = 8;

/**
 * Time-based business events: overdue tasks and invoices, and daily scheduled
 * workflows (FR-09.9, FR-10 scheduled triggers). Each check is idempotent, so
 * running the tick more often than needed never repeats work.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private store: Store, private finance: FinanceModule, private workflow: WorkflowModule, private intervalMs = 60_000) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch((error) => logger.warn('Scheduler tick failed', { error: error instanceof Error ? error.message : String(error) })); }, this.intervalMs);
    this.timer.unref();
    setTimeout(() => { void this.tick().catch(() => undefined); }, 2_000).unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Run every time-based check for every workspace. Returns what changed. */
  async tick(now = new Date()): Promise<Record<string, unknown>> {
    if (this.running) return { skipped: true };
    this.running = true;
    try {
      const businesses = await this.store.list<Record<string, unknown>>('businesses');
      const summary: Record<string, unknown> = {};
      for (const business of businesses) {
        const businessId = String(business.id);
        const ctx = await systemContext(this.store, businessId, 'scheduler');
        if (!ctx) continue;
        const zone = String(business.timezone || 'UTC');
        const today = todayIn(zone, now);
        const overdueTasks = await this.markOverdueTasks(ctx.businessId, today);
        const overdueInvoices = await this.finance.markOverdue(ctx);
        let scheduled = 0;
        if (hourIn(zone, now) >= DAILY_HOUR && business.lastDailyRun !== today) {
          scheduled = await this.workflow.runScheduled(ctx, today);
          await this.store.update('businesses', businessId, { lastDailyRun: today }, ctx);
        }
        summary[businessId] = { overdueTasks, overdueInvoices, scheduled };
      }
      return summary;
    } finally {
      this.running = false;
    }
  }

  private async markOverdueTasks(businessId: string, today: string): Promise<string[]> {
    const ctx = await systemContext(this.store, businessId, 'scheduler');
    if (!ctx) return [];
    const tasks = await this.store.list<Record<string, unknown>>('tasks', (task) =>
      !['Done', 'Completed'].includes(String(task.status)) && Boolean(task.dueDate) && String(task.dueDate) < today && task.deadlineNotified !== task.dueDate, ctx);
    const changed: string[] = [];
    for (const task of tasks) {
      await this.store.update('tasks', String(task.id), { overdue: true, deadlineNotified: task.dueDate }, ctx);
      changed.push(String(task.id));
      if (task.who) await notifyEmployee(this.store, ctx, String(task.who), { title: `Task overdue: ${String(task.title || task.id)}`, body: `It was due ${String(task.due || task.dueDate)}.`, type: 'task', go: '#/tasks' });
      bus.emit('business-event', {
        type: 'task.deadline',
        businessId,
        payload: { taskId: task.id, title: task.title, who: task.who, status: task.status, priority: task.priority ?? task.prio, dueDate: task.dueDate },
        occurredAt: new Date().toISOString(),
        eventId: `task.deadline:${String(task.id)}:${String(task.dueDate)}`
      });
    }
    return changed;
  }
}
