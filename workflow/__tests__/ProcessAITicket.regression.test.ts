/**
 * core.ProcessAITicket@1.4.10 must not change while reactor.ProcessAIWorkItem is
 * extracted from it (reactory-atlassian spec §21.5).
 *
 * Its id is pinned by reactory-core's PROCESS_AI_TICKET_WORKFLOW_ID and still serves
 * the Support dispatch path, so the body is frozen byte for byte. If this fails, the
 * parent was edited: either revert that edit, or ship it as a NEW version together
 * with the reactory-core pin (see the version comment at the top of
 * ProcessAITicket.yaml), carry it into ProcessAIWorkItem.yaml (the parity suite will
 * say where), and only then update the digest below.
 *
 * ── Digest history ───────────────────────────────────────────────────────────
 *
 *  7b13550e  the extraction baseline (reactor.ProcessAIWorkItem@1.0.0).
 *  351a04e3  REACTORY-302016408/20261231/2928106541 — two edits to the programme
 *            report bridge and the publish path, both carried into
 *            ProcessAIWorkItem.yaml (the parity suite is green):
 *              * readProgrammeReportStatus / readProgrammeReportPrUrl /
 *                readProgrammeReportError report a PARKED run as 'blocked' WITH its
 *                pull request url, so a package whose PR merged while the run was
 *                waking is verified by gh instead of being settled failed;
 *              * commitChanges reports the signature it made (%G? + verifier) and
 *                readPublishReadiness blocks on an unverifiable commit; pushBranch
 *                and republishPush read the remote ref back and refuse to call a
 *                ref that is not HEAD published.
 *            A version bump was not available here: the id is matched verbatim by
 *            the runner and pinned in reactory-core, and 1.4.10 is the version this
 *            repository ships (see the version comment in ProcessAITicket.yaml).
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { readRegistry, WORKFLOW_DIR } from './support/workflowYaml';

const FROZEN_SHA256 = '351a04e39166f049cc86aa5d3086c67c837d20cb5c12c27a44fa6a3437e8e0e8';

describe('core.ProcessAITicket@1.4.10 is unchanged by the ProcessAIWorkItem extraction', () => {
  it('keeps ProcessAITicket.yaml byte for byte', () => {
    const bytes = fs.readFileSync(path.join(WORKFLOW_DIR, 'ProcessAITicket.yaml'));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(FROZEN_SHA256);
  });

  it('keeps its registry entry, so it still provisions core/ProcessAITicket/1.4.10', () => {
    expect(readRegistry().filter((e) => e.name === 'ProcessAITicket')).toEqual([
      { nameSpace: 'core', name: 'ProcessAITicket', filename: 'ProcessAITicket.yaml', version: '1.4.10' },
    ]);
  });

  it('registers the child as a separate workflow, not in place of the parent', () => {
    const ids = readRegistry().map((e) => `${e.nameSpace}.${e.name}@${e.version}`);
    expect(ids).toEqual(expect.arrayContaining(['core.ProcessAITicket@1.4.10', 'reactor.ProcessAIWorkItem@1.0.0']));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
