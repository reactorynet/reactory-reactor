import template from 'lodash/template';
import moment from 'moment';
import ProjectHome from '../project';
import ProjectActivity from '../projectActivity';
import ProjectDeployments from '../projectDeployments';
import ProjectDocumentation from '../projectDocumentation';
import ProjectHistory from '../projectHistory';
import { ProjectHistoryTableSchema } from '../projectHistory/schema';
import ProjectIncidents from '../projectIncidents';
import ProjectInfo from '../projectInfoPanel';
import ProjectMetrics from '../projectMetrics';
import ProjectOverview from '../projectOverview';
import ProjectSecurity from '../projectSecurity';
import ProjectTeam from '../projectTeamPanel';
import Forms from '../index';

/**
 * Guards the project panels against the ways they have broken: a widget the
 * client does not have takes the whole tab down, and a field the layout does not
 * name is never drawn (`ui:grid-layout` is the render list; see
 * REACTORY-302016408/20261014/2327145804).
 */

/** Registered by the client: src/components/reactory/form-engine/widgets/index.tsx. */
const CLIENT_WIDGETS = [
  'CardWidget', 'ContentWidget', 'DateWidget', 'LabelWidget', 'LineChartWidget', 'LinkFieldWidget', 'MaterialListWidget',
  'MaterialTableWidget', 'SelectWidget', 'SelectWithDataWidget', 'StaticContentWidget',
];

const panels: Array<[string, any]> = [
  ProjectHome, ProjectActivity, ProjectDeployments, ProjectDocumentation, ProjectHistory, ProjectIncidents, ProjectInfo,
  ProjectMetrics, ProjectOverview, ProjectSecurity, ProjectTeam,
].map((form: any) => [form.name, form]);

const schemaOf = (form: any) => (typeof form.schema === 'function' ? ProjectHistoryTableSchema : form.schema);

/** Every object level of a form with the part of the uiSchema that lays it out. */
const levels = (schema: any, ui: any, at: string): Array<{ at: string; schema: any; ui: any }> => [
  { at, schema, ui },
  ...Object.entries<any>(schema.properties ?? {})
    .filter(([name, child]) => child.type === 'object' && ui?.[name]?.['ui:grid-layout'])
    .flatMap(([name, child]) => levels(child, ui[name], `${at}.${name}`)),
];

const collect = (value: any, key: string): any[] =>
  value && typeof value === 'object'
    ? Object.entries(value).flatMap(([name, child]) => [...(name === key ? [child] : []), ...collect(child, key)])
    : [];

describe('project panels', () => {
  it.each(panels)('%s uses only widgets that exist', (_name, form) => {
    const provided = [...CLIENT_WIDGETS, ...(form.widgetMap ?? []).map(({ widget }: any) => widget)];
    expect(collect(form.uiSchema, 'ui:widget').filter((widget) => !provided.includes(widget))).toEqual([]);
  });

  it.each(panels)('%s lays out every field it configures, and no field it does not have', (_name, form) => {
    for (const level of levels(schemaOf(form), form.uiSchema, form.name)) {
      const rows = level.ui['ui:grid-layout'];
      if (!rows) continue;
      const declared = Object.keys(Object.assign({}, ...rows));
      const fields = Object.keys(level.schema.properties);
      const configured = fields.filter((field) => level.ui[field]?.['ui:widget'] || level.ui[field]?.['ui:grid-layout']);
      expect({ at: level.at, unknown: declared.filter((field) => !fields.includes(field)) }).toEqual({ at: level.at, unknown: [] });
      expect({ at: level.at, missing: configured.filter((field) => !declared.includes(field)) }).toEqual({ at: level.at, missing: [] });
      // The client's grid reads breakpoints directly; `{ size: {...} }` draws nothing.
      for (const [field, size] of Object.entries<any>(Object.assign({}, ...rows))) {
        expect({ field, width: typeof size.xs }).toEqual({ field, width: 'number' });
      }
    }
  });

  it.each(panels)('%s has templates that render with no data', (_name, form) => {
    const props = {
      formData: undefined as any,
      item: {} as any,
      rowData: {} as any,
      formContext: { props: { serviceId: 'p1' } },
      tab_id: 'overview',
      reactory: { utils: { moment, humanDate: { relativeTime: () => '' } } },
    };
    const walk = (value: any, at: string) => {
      if (typeof value === 'string' && value.includes('${')) {
        const render = () => template(value)(props);
        expect({ at, renders: (() => { try { render(); return true; } catch (error) { return String(error); } })() }).toEqual({ at, renders: true });
        expect(render()).not.toMatch(/undefined|null|NaN|Invalid date/);
      } else if (value && typeof value === 'object') {
        Object.entries(value).forEach(([key, child]) => walk(child, `${at}.${key}`));
      }
    };
    // List entries always exist, so their required fields may be assumed; check the rest.
    const { ...ui } = form.uiSchema;
    const withoutLists = JSON.parse(JSON.stringify(ui), (_key, value) =>
      ['MaterialListWidget', 'MaterialTableWidget', 'SelectWithDataWidget'].includes(value?.['ui:widget']) ? null : value);
    walk(withoutLists, form.name);
  });

  it('gives every tab of the project page a registered panel', () => {
    const names = (Forms as any[]).map(({ nameSpace, name, version }) => `${nameSpace}.${name}@${version}`);
    const missing = (ProjectHome as any).widgetMap.filter(({ componentFqn }: any) => !names.includes(componentFqn));
    expect(missing).toEqual([]);
    const tabs = (ProjectHome as any).uiSchema['ui:tab-layout'].map(({ field }: any) => field);
    expect(tabs).toEqual(expect.arrayContaining(['overview', 'activity', 'incidents', 'deployments']));
    tabs.forEach((tab: string) => expect((ProjectHome as any).uiSchema[tab]['ui:widget']).toBeDefined());
  });

  it('opens the overview in the mode its save is defined for', () => {
    const { mode } = (ProjectHome as any).uiSchema.overview['ui:props'];
    expect((ProjectOverview as any).graphql.mutation[mode].name).toBe('ReactorUpdateProject');
  });

  it.each(panels.filter(([, form]) => form.graphql?.query))('%s asks for the project it was given', (_name, form) => {
    expect(form.graphql.query.variables).toEqual({ 'props.serviceId': 'name' });
  });
});
