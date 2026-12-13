/**
 * core.ProcessAITicket@1.4.8 must not change while reactor.ProcessAIWorkItem is
 * extracted from it (reactory-atlassian spec §21.5).
 *
 * Its id is pinned by reactory-core's PROCESS_AI_TICKET_WORKFLOW_ID and still serves
 * the Support dispatch path, so the body is frozen byte for byte. If this fails, the
 * parent was edited: either revert that edit, or ship it as a NEW version together
 * with the reactory-core pin (see the version comment at the top of
 * ProcessAITicket.yaml), carry it into ProcessAIWorkItem.yaml (the parity suite will
 * say where), and only then update the digest below.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { readRegistry, WORKFLOW_DIR } from './support/workflowYaml';

const FROZEN_SHA256 = 'dfa202fe4ae0cba66ab37db182028e37368f68b30634f9149fa4f02d52dbaf08';

describe('core.ProcessAITicket@1.4.8 is unchanged by the ProcessAIWorkItem extraction', () => {
  it('keeps ProcessAITicket.yaml byte for byte', () => {
    const bytes = fs.readFileSync(path.join(WORKFLOW_DIR, 'ProcessAITicket.yaml'));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(FROZEN_SHA256);
  });

  it('keeps its registry entry, so it still provisions core/ProcessAITicket/1.4.8', () => {
    expect(readRegistry().filter((e) => e.name === 'ProcessAITicket')).toEqual([
      { nameSpace: 'core', name: 'ProcessAITicket', filename: 'ProcessAITicket.yaml', version: '1.4.8' },
    ]);
  });

  it('registers the child as a separate workflow, not in place of the parent', () => {
    const ids = readRegistry().map((e) => `${e.nameSpace}.${e.name}@${e.version}`);
    expect(ids).toEqual(expect.arrayContaining(['core.ProcessAITicket@1.4.8', 'reactor.ProcessAIWorkItem@1.0.0']));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
