/**
 * Project activity over REST, for pipelines and tools that do not speak
 * GraphQL. It stores and returns the same things as `ReactorReportProjectData`
 * and the fields of `ReactorProject`.
 *
 *   POST /reactor-projects/:project/data        a whole report
 *   POST /reactor-projects/:project/:section    one section of it
 *   GET  /reactor-projects/:project/status      the project at a glance
 *   GET  /reactor-projects/:project/:section    the newest records of a kind
 *
 * `:project` is the project's id, FQN or name, encoded for a URL.
 */
import { Router, type Request, type Response } from 'express';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { projectScopeFilter, requireMember, requireProjectReporter } from '../../services/reactor/access';
import { RecordError } from '../../services/projectRecords/normalize';
import { KIND_OF_SECTION, NotFound, sectionReport } from './sections';
import {
  environmentsOf,
  projectCommits,
  projectIncidentStats,
  projectRecords,
  recordService,
} from '../../services/projectRecords/projectStatus';
import type { IReactorProject, ReactorProjectService } from '../../types/service.types';

type Context = Reactory.Server.IReactoryContext;
type Handler = (context: Context, project: Partial<IReactorProject>, req: Request) => Promise<{ status?: number; body: any }>;

const projectOf = async (context: Context, idOrName: string): Promise<Partial<IReactorProject>> => {
  const project = await context
    .getService<ReactorProjectService>('reactor.ReactorProjectService@1.0.0')
    .getProject(idOrName, projectScopeFilter(context));
  if (!project) throw new NotFound('Project not found');
  return project;
};

const endpoint = (gate: (context: Context, operation: string) => any, handler: Handler) => async (req: Request, res: Response) => {
  const context: Context = (req as any).context;
  try {
    gate(context, `${req.method} ${req.baseUrl}`);
    const { status = 200, body } = await handler(context, await projectOf(context, req.params.project), req);
    res.status(status).json(body);
  } catch (error) {
    if (error instanceof NotFound) res.status(404).json({ error: error.message });
    else if (error instanceof RecordError) res.status(400).json({ error: error.message });
    else if (error instanceof InsufficientPermissions) res.status(403).json({ error: error.message });
    else {
      context.error(`${req.method} ${req.baseUrl}${req.path} failed: ${(error as Error)?.message}`);
      res.status(500).json({ error: 'The request could not be completed' });
    }
  }
};

/** Every item refused is a bad request. Some stored is a success that lists the rest. */
const stored = (result: any) => ({
  status: result.failed > 0 && result.created + result.updated === 0 ? 400 : 200,
  body: result,
});

const number = (value: unknown): number | undefined => {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export function projectDataRouter(): Router {
  const router = Router();

  router.post('/:project/data', endpoint(requireProjectReporter, async (context, project, req) =>
    stored(await recordService(context).ingest(project, req.body))));

  router.post('/:project/:section', endpoint(requireProjectReporter, async (context, project, req) =>
    stored(await recordService(context).ingest(project, sectionReport(req.params.section, req.body, req.query.source)))));

  router.get('/:project/status', endpoint(requireMember, async (context, project) => {
    const projects = context.getService<ReactorProjectService>('reactor.ReactorProjectService@1.0.0');
    const [[metrics], incidents, environments, deployments, commits] = await Promise.all([
      projects.getProjectMetrics(project),
      projectIncidentStats(context, project),
      environmentsOf(context, project),
      projectRecords(context, project, 'DEPLOYMENT', { limit: 1 }),
      projectCommits(context, project, { limit: 1 }),
    ]);
    return {
      body: {
        id: String(project._id),
        name: project.name,
        nameSpace: project.nameSpace,
        version: project.version,
        projectStatus: project.projectStatus ?? 'ACTIVE',
        incidents,
        environments,
        lastDeployment: deployments?.[0] ?? null,
        lastCommit: commits?.[0] ?? null,
        metrics: metrics ?? null,
        security: project.security ?? null,
      },
    };
  }));

  router.get('/:project/:section', endpoint(requireMember, async (context, project, req) => {
    const { section } = req.params;
    if (section === 'environments') return { body: await environmentsOf(context, project) };
    const kind = KIND_OF_SECTION.get(section);
    if (!kind) throw new NotFound(`There is no section named ${section}`);
    const open = req.query.open === undefined ? undefined : req.query.open === 'true';
    return {
      body: await projectRecords(context, project, kind, { limit: number(req.query.limit), skip: number(req.query.skip), open }) ?? [],
    };
  }));

  return router;
}
