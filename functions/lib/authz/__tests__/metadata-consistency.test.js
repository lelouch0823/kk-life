import { describe, expect, it } from 'vitest';
import metadata from '../../../../policy/metadata.json';
import { evaluateDecisionWithOpa } from '../opa-engine.js';

describe('authz policy metadata consistency', () => {
  it('keeps role permissions aligned with OPA decisions under declared role scope', async () => {
    const actions = metadata.actions;
    const roleEntries = Object.entries(metadata.roles);

    for (const [role, roleConfig] of roleEntries) {
      const declaredPermissions = new Set(roleConfig.permissions || []);
      const isStoreScoped = roleConfig.scope === 'store';
      const subject = isStoreScoped
        ? {
            role,
            permissions: [],
            assignments_loaded: true,
            assignments: [{ role, scope_type: 'store', scope_id: 'store_consistency' }],
          }
        : {
            role,
            permissions: [],
            assignments_loaded: true,
            assignments: [{ role, scope_type: 'global', scope_id: '*' }],
          };

      for (const action of actions) {
        const decision = await evaluateDecisionWithOpa({
          subject,
          action,
          resource: {
            type: 'api_route',
            path: '/consistency-check',
            ...(isStoreScoped ? { store_id: 'store_consistency' } : {}),
          },
          context: { method: 'GET' },
        });

        const expectedAllow = role === 'admin' ? true : declaredPermissions.has(action);
        expect(decision.allow, `role=${role} action=${action} expected=${expectedAllow}`).toBe(
          expectedAllow
        );
      }
    }
  });

  it('denies all actions when store-scoped roles lack explicit store assignments', async () => {
    const actions = metadata.actions;
    const storeRoles = Object.entries(metadata.roles).filter(([, cfg]) => cfg.scope === 'store');

    for (const [role] of storeRoles) {
      for (const action of actions) {
        const decision = await evaluateDecisionWithOpa({
          subject: { role, permissions: [], assignments: [], assignments_loaded: true },
          action,
          resource: { type: 'api_route', path: '/consistency-check', store_id: 'store_any' },
          context: { method: 'GET' },
        });
        expect(decision.allow, `revoked store role=${role} action=${action}`).toBe(false);
      }
    }
  });
});
