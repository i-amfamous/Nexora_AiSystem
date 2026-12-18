import type { Store } from './store.js';
import type { Context } from './types.js';
import { AGENT_TOOL_MAP } from './ai/tools.js';
import { defaultToolEnabled } from './seed.js';

/**
 * Bring workspaces created by earlier releases up to date. Each step is safe to
 * run on every start: it only changes records that still have the old shape.
 */
export async function upgradeWorkspaces(store: Store): Promise<{ agentTools: number }> {
  let agentTools = 0;
  const permissions = await store.list<Record<string, unknown>>('agentPermissions');
  for (const permission of permissions) {
    const legacy = String(permission.legacyTool || '');
    const mapped = AGENT_TOOL_MAP[legacy];
    // Earlier releases stored unmapped tools under their screen name and
    // switched them off, so agents could never reply or draft orders.
    if (!mapped || permission.tool === mapped) continue;
    const ctx = { businessId: String(permission.businessId || '') } as Context;
    await store.update('agentPermissions', String(permission.id), {
      tool: mapped,
      enabled: defaultToolEnabled(String(permission.agentId), legacy)
    }, ctx);
    agentTools++;
  }
  return { agentTools };
}
