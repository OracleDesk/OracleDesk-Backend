import { Router } from 'express';
import type { RequestHandler } from 'express';
import { requireAuth, requirePermission, requireStepUp } from '../middlewares/auth.middleware';
import { adminIdempotent } from '../middlewares/idempotency.middleware';
import { cachePolicy } from '../middlewares/cache.middleware';
import { getPortfolio, getPositions } from '../controllers/portfolio.controller';
import {
  ackDispute,
  ackSpecCompat,
  addOperationSignature,
  cancelDisputeTx,
  cancelTreasuryOperation,
  createOperation,
  getAdminAudit,
  getAdminRoles,
  getAdmins,
  getAgentControls,
  getAgentKeys,
  getAgentDecisions,
  getAgentDecisionCycles,
  getAgentDecisionCycleFunnel,
  getReconciliationRun,
  getSpecCompat,
  getChainSigningKeys,
  registerChainSigningKey,
  retireChainSigningKey,
  getSystemStatus,
  getChainFeesReport,
  getExecutionQuality,
  pauseAgentControl,
  postGrantAdmin,
  postRevokeAdmin,
  resumeAgentControl,
  getTraceAuditSummary,
  getTreasury,
  getTreasuryOperation,
  getOperationSep7Status,
  issueOperationSep7,
  getDisputes,
  getPriceMarketsHealth,
  listReconciliationRuns,
  listTreasuryOperations,
  recordTreasuryOperation,
  submitTreasuryOperation,
  triggerReconciliationRun,
  triggerTraceAuditRun,
  voidDisputeTx,
  getLlmCanary,
  setLlmModelDemotion,
  listForeignTraceCopies,
  acknowledgeForeignTraceCopy,
} from '../controllers/admin.controller';

const router = Router();

router.use(requireAuth);

/**
 * Guard chain for every admin mutation (#453): permission, then step-up, then
 * idempotency, in that order so a replayed response never skips the first two.
 * A second distinct request is safe at the domain level: pause/resume are
 * idempotent by state, submit refuses unless the operation is READY, and
 * cancel-tx/void-tx only build unsigned transactions.
 */
function adminMutation(
  permission: Parameters<typeof requirePermission>[0],
  opts: { audit?: boolean; lockSeconds?: number } = {},
): RequestHandler[] {
  const perm = opts.audit === undefined ? requirePermission(permission) : requirePermission(permission, { audit: opts.audit });
  return [perm, requireStepUp, adminIdempotent({ lockSeconds: opts.lockSeconds })];
}

// Admin management (#49). Reading the admin list and audit trail requires
// step-up; grant/revoke additionally require admin.manage. The service writes
// the audit row in the same transaction as the change, so they opt out of the
// generic request audit.
router.get('/admins', requirePermission('admin.read'), requireStepUp, getAdmins);
router.get('/roles', requirePermission('admin.read'), getAdminRoles);
router.post('/admins/grant', ...adminMutation('admin.manage', { audit: false }), postGrantAdmin);
router.post('/admins/revoke', ...adminMutation('admin.manage', { audit: false }), postRevokeAdmin);
router.get('/audit', requirePermission('admin.audit.read'), requireStepUp, getAdminAudit);

router.get('/treasury', requirePermission('treasury.read'), getTreasury);
router.get('/treasury/operations', requirePermission('treasury.read'), listTreasuryOperations);
router.post('/treasury/operations', ...adminMutation('treasury.operate'), createOperation);
router.get('/treasury/operations/:id', requirePermission('treasury.read'), getTreasuryOperation);
router.get('/treasury/operations/:id/sep7', requirePermission('treasury.read'), getOperationSep7Status);
router.post('/treasury/operations/:id/sep7', ...adminMutation('treasury.operate'), issueOperationSep7);
router.post('/treasury/operations/:id/signatures', ...adminMutation('treasury.operate'), addOperationSignature);
router.post('/treasury/operations/:id/submit', ...adminMutation('treasury.operate', { lockSeconds: 90 }), submitTreasuryOperation);
router.post('/treasury/operations/:id/record', ...adminMutation('treasury.operate'), recordTreasuryOperation);
router.post('/treasury/operations/:id/cancel', ...adminMutation('treasury.operate'), cancelTreasuryOperation);
router.get('/agents/controls', requirePermission('agents.manage'), getAgentControls);
router.get('/agents/keys', requirePermission('agents.manage'), getAgentKeys);
router.get('/agent-decisions', requirePermission('admin.read'), getAgentDecisions);
router.get('/agent-decisions/cycles', requirePermission('admin.read'), getAgentDecisionCycles);
router.get('/agent-decisions/cycles/:cycleId', requirePermission('admin.read'), getAgentDecisionCycleFunnel);
router.post('/agents/:agent/pause', ...adminMutation('agents.manage'), pauseAgentControl);
router.post('/agents/:agent/resume', ...adminMutation('agents.manage'), resumeAgentControl);
router.get('/status', requirePermission('admin.read'), getSystemStatus);
// Live, un-delayed portfolio detail (#457); the public routes serve a delayed view.
router.get('/portfolio', requirePermission('admin.read'), cachePolicy({ kind: 'no-store' }), getPortfolio);
router.get('/portfolio/positions', requirePermission('admin.read'), cachePolicy({ kind: 'no-store' }), getPositions);
router.get('/crons/:job/runs', requirePermission('admin.read'), getCronRuns);
router.get('/fees', requirePermission('admin.read'), getChainFeesReport);
router.get('/execution-quality', requirePermission('admin.read'), getExecutionQuality);
router.get('/disputes', requirePermission('disputes.manage'), getDisputes);
router.post('/disputes/:id/ack', ...adminMutation('disputes.manage'), ackDispute);
router.post('/disputes/:id/cancel-tx', ...adminMutation('disputes.manage'), cancelDisputeTx);
router.post('/disputes/:id/void-tx', ...adminMutation('disputes.manage'), voidDisputeTx);
router.get('/trace-audit', requirePermission('trace_audit.run'), getTraceAuditSummary);
router.post('/trace-audit/run', ...adminMutation('trace_audit.run'), triggerTraceAuditRun);
router.get('/reconciliation/runs', requirePermission('reconciliation.run'), listReconciliationRuns);
router.get('/reconciliation/runs/:id', requirePermission('reconciliation.run'), getReconciliationRun);
router.post('/reconciliation/run', ...adminMutation('reconciliation.run'), triggerReconciliationRun);
// Spec compatibility report from the boot gate (#34): read-only diagnostics.
router.get('/chain/spec-compat', requirePermission('admin.read'), getSpecCompat);
// Agent trace signing keys (#273): permission- and step-up-guarded only.
router.get('/chain/signing-keys', requirePermission('chain.signing_keys'), requireStepUp, getChainSigningKeys);
router.post('/chain/signing-keys/register', ...adminMutation('chain.signing_keys'), registerChainSigningKey);
router.post('/chain/signing-keys/:publicKey/retire', ...adminMutation('chain.signing_keys'), retireChainSigningKey);

// LLM canary diagnostics and admin control (#296, #398)
router.get('/llm/canary', requirePermission('admin.read'), getLlmCanary);
router.post('/llm/canary/demotion', requirePermission('agents.manage'), requireStepUp, setLlmModelDemotion);
router.get('/trace-audit/foreign-copies', requirePermission('admin.read'), listForeignTraceCopies);
router.post('/trace-audit/foreign-copies/:id/ack', requirePermission('admin.read'), requireStepUp, acknowledgeForeignTraceCopy);

// Portfolio risk snapshots (#280)
import { getRiskPortfolio, getRiskPortfolioHistory, runRiskPortfolio } from '../controllers/risk.controller';
router.get('/risk/portfolio', requirePermission('admin.read'), getRiskPortfolio);
router.get('/risk/portfolio/history', requirePermission('admin.read'), getRiskPortfolioHistory);
router.post('/risk/portfolio/run', ...adminMutation('agents.manage'), runRiskPortfolio);

// Market generation saga runs (#242)
import {
  cancelGenerationRun,
  getGenerationRun,
  listGenerationRuns,
  retryGenerationRun,
  startGenerationRun,
} from '../controllers/generation-runs.controller';
router.get('/generation-runs', requirePermission('markets.generate'), listGenerationRuns);
router.get('/generation-runs/:id', requirePermission('markets.generate'), getGenerationRun);
router.post('/generation-runs', ...adminMutation('markets.generate'), startGenerationRun);
router.post('/generation-runs/:id/cancel', ...adminMutation('markets.generate'), cancelGenerationRun);
router.post('/generation-runs/:id/retry', ...adminMutation('markets.generate'), retryGenerationRun);

export default router;
