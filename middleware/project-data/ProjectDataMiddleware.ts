import type Express from 'express';
import passport from 'passport';
import { projectDataRouter } from './routes';

// The server awaits a middleware declared `async`, so this has to return a promise.
const ProjectDataMiddleware = async (app: Express.Application): Promise<void> => {
  app.use('/reactor-projects', passport.authenticate('jwt', { session: false }), projectDataRouter());
};

const ProjectDataMiddlewareDefinition: Reactory.Server.ReactoryMiddlewareDefinition = {
  nameSpace: 'reactor',
  name: 'ReactorProjectDataMiddleware',
  version: '1.0.0',
  description: 'REST routes for reporting and reading project activity',
  component: ProjectDataMiddleware,
  ordinal: 21,
  type: 'configuration',
  async: true,
};

export default ProjectDataMiddlewareDefinition;
