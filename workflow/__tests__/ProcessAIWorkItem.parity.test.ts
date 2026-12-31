/**
 * Parity: reactor.ProcessAIWorkItem@1.0.0 runs core.ProcessAITicket@1.4.10's own
 * engineering code. See ProcessAIWorkItem.contract_plan.md (P1–P5).
 *
 * The child was extracted so the integrity-critical machinery - review provenance,
 * engineer-commit recovery, signed-commit checks, post-publication budgets, merge
 * handling - exists ONCE. The parent's behaviour suites exercise those scripts;
 * this suite proves the child's copies are the same scripts, wired the same way.
 *
 * IF THIS FAILS after a change to ProcessAITicket.yaml, carry the change into
 * ProcessAIWorkItem.yaml as well (or, if the two pipelines are meant to differ,
 * add the step to the allowlist below with the reason). Do not loosen the
 * normalisation.
 */
import { IStep, parseWorkflow } from './support/workflowYaml';

const parent = parseWorkflow('ProcessAITicket.yaml');
const child = parseWorkflow('ProcessAIWorkItem.yaml');

/** Steps of the parent that the child replaces with tracker plumbing. */
const REMOVED = [
  'loadTicket', // the work item is input; there is no load
  'ticketGuard', // → runClaimedGate
  'logTicketNotFound',
  'setRunStatusNoTicket',
  'setPrStateNoTicket',
  'markInProgress', // folded into trackerRunClaimed
  'resolvedNotify', // → trackerCompleteRun
  'readExhaustedNotifyEvent',
  'exhaustedNotify',
];

/** Steps only the child has. */
const ADDED = [
  'setWorkItemRef',
  'setWorkItemId',
  'setWorkItemTitle',
  'setWorkItemDescription',
  'setWorkItemType',
  'setWorkItemPriority',
  'setWorkItemStatus',
  'seedRunHaltReason',
  'trackerRunClaimed',
  'runClaimedGate',
  'logRunClaimRefused',
  'setRunHaltReasonClaim',
  'setRunStatusClaimRefused',
  'setPrStateClaimRefused',
  'trackerRunStarted',
  'completeRunBaselineBlocked',
  'completeRunEngineerCommitBlocked',
  'completeRunPublishBlocked',
  'trackerPrInReview',
  'trackerPrRecorded',
  'readTrackerMergeSha',
  'readTrackerOutcome',
  'readTrackerReason',
  'readTrackerSummary',
  'readTrackerPrUrl',
  'readTrackerPrNumber',
  'trackerCompleteRun',
  'trackerCompleteRunLanded',
  'trackerOutcomeAcceptedLog',
  'trackerOutcomeRejectedLog',
];

/** Shared scripts the child deliberately rewrites. */
const SCRIPT_REWRITES: Record<string, string> = {
  guardInputs: 'validates the work item, tracker, repository and human instead of a ticket id',
  resolveWorkdir: 'requires repository.workdir; no process.cwd() fallback',
  readProgrammeReportError: 'names the child and the halt reason',
  prepareWorktree: 'passes the worktree path, branch and base to git as an argument list',
};

/** Shared, non-script config the child deliberately changes (beyond the renames). */
const CONFIG_REWRITES: Record<string, string> = {
  guardInputs: 'object inputs',
  resolveWorkdir: 'repository.workdir, fails closed',
  readProgrammeReportError: 'REASON env',
  prepareWorktree: 'branch keyed on the normalised reference; taskType from repository',
  engineer: 'work item framed as untrusted task input',
  review: 'work item framed as untrusted task input',
  confirmationReview: 'work item framed as untrusted task input',
  postPublishReview: 'work item framed as untrusted task input',
  resolvedLog: 'dependsOn the transition (the notify step is gone)',
  openWorkspaceNote: 'dependsOn the base-warning gate (markInProgress is gone)',
  resolveProvider: 'dependsOn the normalise block (loadTicket is gone)',
  submoduleBaselineHalt: 'dependsOn the tracker write before it',
  publishBlockHalt: 'dependsOn the tracker write before it',
  engineerCommitHalt: 'dependsOn the tracker write before it',
  readCreatedPrState: 'dependsOn the tracker PR record before it',
  programmeOutcomeGate: 'dependsOn the tracker outcome before it',
};

/** Map the child's text back onto the parent's, one rename at a time. */
const toParent = (text: string): string =>
  text
    .split('reactor.ProcessAIWorkItem@1.0.0').join('core.ProcessAITicket@1.4.10')
    .split('reactor.ProcessAIWorkItem').join('core.ProcessAITicket')
    .split('variables.workItemRef').join('steps.loadTicket.result.reference')
    .split('variables.workItemId').join('steps.loadTicket.result.id')
    .split('variables.workItemTitle').join('steps.loadTicket.result.request')
    .split('variables.workItemDescription').join('steps.loadTicket.result.description')
    .split('variables.workItemType').join('steps.loadTicket.result.requestType')
    .split('variables.workItemPriority').join('steps.loadTicket.result.priority')
    .split('variables.workItemStatus').join('steps.loadTicket.result.status')
    .split('${input.human.reactoryUserId}').join('${steps.loadTicket.result.assignedToEmail}');

const ids = (wf: typeof parent): string[] => wf.flat.map((f) => f.step.id);
const shared = ids(parent).filter((id) => child.has(id));
const isTrackerCall = (step: IStep): boolean => step.type === 'service_invoke' && step.config?.service === 'reactor.TrackerAdapterRouter@1.0.0';

/** A step's own config, without its nested step lists (those are compared step by step). */
const ownConfig = (step: IStep): Record<string, any> => {
  const config = Object.assign({}, step.config || {});
  delete config.thenSteps;
  delete config.elseSteps;
  delete config.steps;
  return { name: step.name, dependsOn: step.dependsOn, continueOnError: step.continueOnError, config };
};

describe('ProcessAIWorkItem parity with core.ProcessAITicket@1.4.10', () => {
  it('P1 removes and adds exactly the tracker plumbing', () => {
    expect(ids(parent).filter((id) => !child.has(id)).sort()).toEqual([...REMOVED].sort());
    expect(ids(child).filter((id) => !parent.has(id)).sort()).toEqual([...ADDED].sort());
  });

  it('P2 keeps every shared step in the same order', () => {
    const childOrder = ids(child).filter((id) => parent.has(id));
    expect(childOrder).toEqual(shared);
  });

  it('P2 keeps every shared step under the same parent', () => {
    const where = (wf: typeof parent, id: string): string => {
      const flat = wf.flat.find((f) => f.step.id === id)!;
      return flat.ancestors.map((a) => (a === 'runClaimedGate' ? 'ticketGuard' : a)).join('/');
    };
    const moved = shared.filter((id) => where(parent, id) !== where(child, id));
    expect(moved).toEqual([]);
  });

  it('P3 runs byte-identical scripts, apart from the listed rewrites', () => {
    const differing = shared
      .filter((id) => parent.byId(id).type === 'cli_command')
      .filter((id) => {
        const p = parent.byId(id).config!;
        const c = child.byId(id).config!;
        return p.command !== c.command || JSON.stringify(p.args) !== toParent(JSON.stringify(c.args));
      });
    expect(differing.sort()).toEqual(Object.keys(SCRIPT_REWRITES).sort());
  });

  it('P3 checks a meaningful number of scripts', () => {
    expect(shared.filter((id) => parent.byId(id).type === 'cli_command').length).toBeGreaterThan(120);
  });

  it('P4 evaluates the same conditions', () => {
    const differing = shared
      .filter((id) => parent.byId(id).type === 'condition' || parent.byId(id).type === 'while')
      .filter((id) => parent.byId(id).config!.condition !== toParent(String(child.byId(id).config!.condition)));
    expect(differing).toEqual([]);
  });

  it('P5 keeps every other shared step identical once the renames are mapped back', () => {
    const differing = shared
      .filter((id) => !isTrackerCall(child.byId(id)))
      .filter((id) => JSON.stringify(ownConfig(parent.byId(id))) !== toParent(JSON.stringify(ownConfig(child.byId(id)))));
    expect(differing.sort()).toEqual(Object.keys(CONFIG_REWRITES).sort());
  });

  it('P5 replaces every support call with a router call at the same place', () => {
    const supportCalls = parent.flat
      .map((f) => f.step)
      .filter((s) => s.type === 'service_invoke' && s.config!.service === 'core.ReactorySupportWorkflowService@1.0.0');
    expect(supportCalls).toHaveLength(33);
    supportCalls
      .filter((s) => !REMOVED.includes(s.id))
      .forEach((s) => {
        expect(isTrackerCall(child.byId(s.id))).toBe(true);
        const expected = s.config!.method === 'addComment' ? 'addRunComment' : 'transitionRun';
        expect(`${s.id}:${child.byId(s.id).config!.method}`).toBe(`${s.id}:${expected}`);
        if (s.config!.method === 'addComment') {
          expect(toParent(String(child.byId(s.id).config!.params.body))).toBe(String(s.config!.params.comment));
        }
      });
  });
});
