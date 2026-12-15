/**
 * The building blocks of the project panels, so every panel shows a figure, a
 * list or a chart the same way and names only widgets the client registers.
 *
 * Templates are lodash templates run by the widget. `formData` is the field's
 * value; in a list, `item` is the entry. A list's primary text goes through the
 * translator first, which reads `:` as a namespace separator, so keep it out of
 * primary text: use `||`, not `?:`.
 */

type Size = { xs: number; sm: number; md: number; lg: number; xl: number };

/** A field's width: full on a phone, `md` of 12 columns from a tablet up. */
export const width = (md: number, sm = 12): Size => ({ xs: 12, sm, md, lg: md, xl: md });

export const grid = (layout: Record<string, Size>, options: Record<string, any> = {}) => ({
  'ui:field': 'GridLayout',
  'ui:grid-layout': [layout],
  ...options,
});

/** The frame of a read-only panel: no toolbar, no submit button. */
export const panel = (layout: Record<string, Size>, fields: Record<string, any>): Reactory.Schema.IFormUISchema => ({
  'ui:form': {
    toolbarStyle: { display: 'none', height: 0 },
    showSubmit: false,
    showRefresh: false,
    componentType: 'div',
    style: { display: 'flex', flexDirection: 'column' },
  },
  ...grid(layout),
  ...fields,
} as any);

export const ago = (value: string): string => `reactory.utils.moment(${value}).fromNow()`;

/** One figure or word with its title above. `format` defaults to the value, or a dash when there is none. */
export const stat = (icon?: string, format?: string) => ({
  'ui:widget': 'LabelWidget',
  'ui:options': {
    variant: 'h6',
    format: format ?? '${formData === null || formData === undefined || formData === "" ? "–" : formData}',
    ...(icon ? { icon, iconPosition: 'left' } : {}),
  },
});

/** A yes/no value with its name beside it. Says when it is simply not known. */
export const yesNo = (icon: string, name: string) => ({
  'ui:widget': 'LabelWidget',
  // The form puts a boolean's label after its control, as for a checkbox.
  'ui:label': false,
  'ui:options': {
    variant: 'body1',
    icon,
    iconPosition: 'left',
    format: `${name}: \${formData === true ? "yes" : formData === false ? "no" : "not recorded"}`,
  },
});

export const when = (icon: string, never: string) => stat(icon, `\${formData ? ${ago('formData')} : "${never}"}`);

export const link = (icon: string, title: string, none: string) => ({
  'ui:widget': 'LinkFieldWidget',
  'ui:options': {
    format: '${formData || "#"}',
    title: `\${formData ? "${title}" : "${none}"}`,
    icon,
    useRouter: false,
    openInNewWindow: true,
    sx: { textTransform: 'none', justifyContent: 'flex-start' },
  },
});

/** An object shown as a card: a person, a team, a business unit. */
export const card = (title: string, description: string) => ({
  'ui:widget': 'CardWidget',
  'ui:options': {
    title,
    description,
    headerOptions: { sx: { textAlign: 'center' } },
    imageOptions: { width: 96, height: 96, sx: { width: 96, height: 96, borderRadius: '50%', mb: 2 } },
  },
});

/** A person or a named thing, with the part they play in the project. */
export const personCard = (role: string) =>
  card(
    '${[formData?.firstName, formData?.lastName].filter(Boolean).join(" ") || "Not set"}',
    `\${["${role}", formData?.email].filter(Boolean).join(" · ")}`,
  );

export const namedCard = (role: string) =>
  card('${formData?.name || "Not set"}', `\${["${role}", formData?.description].filter(Boolean).join(" · ")}`);

const STATUS_ICONS = {
  default: 'radio_button_unchecked',
  OPEN: 'error_outline',
  ACKNOWLEDGED: 'visibility',
  IN_PROGRESS: 'hourglass_empty',
  RESOLVED: 'check_circle',
  CLOSED: 'cancel',
  MERGED: 'merge_type',
  DRAFT: 'edit',
  PENDING: 'schedule',
  DEPLOYING: 'hourglass_empty',
  SUCCESS: 'check_circle',
  FAILED: 'error',
  ROLLBACK: 'undo',
};

export interface ListOptions {
  primary: string;
  secondary: string;
  empty: string;
  /** A fixed icon; without one the entry's status picks it. */
  icon?: string;
  /** Opens this address when the entry has one. */
  href?: string;
  people?: boolean;
}

export const list = ({ primary, secondary, empty, icon, href, people }: ListOptions) => ({
  'ui:widget': 'MaterialListWidget',
  'ui:options': {
    // The field's own label is the heading.
    showTitle: false,
    pagination: { variant: 'none' },
    showEmptyListItem: true,
    emptyListItemText: empty,
    primaryText: primary,
    secondaryText: secondary,
    ...(href ? { href } : {}),
    ...(people ? { showAvatar: true, avatar: '${item.avatar}', avatarAlt: '${item.name}' } : {}),
    ...(people ? {} : icon ? { icon } : { iconField: 'status', iconFieldMap: STATUS_ICONS }),
    listProps: { dense: true, sx: { maxHeight: 420, overflow: 'auto' } },
  },
});

export interface Series {
  dataKey: string;
  name: string;
  stroke: string;
}

/** Counts by day. Says so when nothing has been reported instead of drawing a flat line. */
export const dailyChart = (series: Series[], empty: string) => ({
  'ui:widget': 'LineChartWidget',
  'ui:description': false,
  'ui:options': {
    // The field's own label is the heading.
    showTitle: false,
    xKey: 'date',
    series: series.map((line) => ({ type: 'monotone', dot: false, strokeWidth: 2, ...line })),
    emptyText: empty,
    allowDecimals: false,
    bounds: { height: 220 },
  },
});

const PERSON = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    firstName: { type: 'string' },
    lastName: { type: 'string' },
    email: { type: 'string' },
    avatar: { type: 'string' },
  },
};

const NAMED = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    description: { type: 'string' },
    avatar: { type: 'string' },
  },
};

/** Schema fragments for the same blocks. */
export const field = {
  text: (title: string): any => ({ type: 'string', title }),
  date: (title: string): any => ({ type: 'string', format: 'date-time', title }),
  number: (title: string): any => ({ type: 'number', title }),
  flag: (title: string): any => ({ type: 'boolean', title }),
  person: (title: string): any => ({ ...PERSON, title }),
  named: (title: string): any => ({ ...NAMED, title }),
  list: (title: string): any => ({ type: 'array', title, items: { type: 'object', properties: { id: { type: 'string' } } } }),
  series: (title: string, description?: string): any => ({
    type: 'array',
    title,
    ...(description ? { description } : {}),
    items: { type: 'object', properties: { date: { type: 'string' }, value: { type: 'number' } } },
  }),
};

/** A query on one project, named by the panel's `serviceId`. */
export const projectQuery = (selection: string, resultMap: Record<string, any>): Reactory.Forms.IReactoryFormQuery => ({
  name: 'ReactorProjectByName',
  text: `query ReactorProject($name: String!) {
    ReactorProjectByName(name: $name) {
      id
      ${selection}
    }
  }`,
  variables: { 'props.serviceId': 'name' },
  // What is shown changes when a source reports, not when this page does.
  options: { fetchPolicy: 'network-only' },
  resultType: 'object',
  resultMap: { id: 'id', ...resultMap },
} as any);

/** Maps each field onto itself. */
export const same = (...names: string[]): Record<string, string> => Object.fromEntries(names.map((name) => [name, name]));
