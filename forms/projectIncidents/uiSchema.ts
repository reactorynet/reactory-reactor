import { ago, grid, list, panel, stat, when, width } from '../projectPanels/ui';

const hours = '${typeof formData === "number" ? formData + " hours" : "–"}';

const uiSchema = panel(
  { stats: width(12), incidents: width(12), alerts: width(6), errors: width(6) },
  {
    stats: {
      ...grid({
        active: width(2, 6),
        total: width(2, 6),
        trend: width(2, 6),
        lastIncidentAt: width(2, 6),
        mttrHours: width(2, 6),
        mttaHours: width(2, 6),
      }),
      active: stat('warning'),
      total: stat('history'),
      trend: stat('trending_up', '${formData ? formData.toLowerCase() : "–"}'),
      lastIncidentAt: when('event', 'None reported'),
      mttrHours: stat('timer', hours),
      mttaHours: stat('notifications_active', hours),
    },
    incidents: list({
      primary: '${item.title}',
      secondary: `\${[item.status, item.severity, item.environment, ${ago('item.startedAt')}, item.assignee && item.assignee.name].filter(Boolean).join(" · ")}`,
      empty: 'No incidents reported for this project',
      href: '${item.url || ""}',
    }),
    alerts: list({
      primary: '${item.message}',
      secondary: `\${[item.alertType, item.severity, item.environment, item.source, ${ago('item.created')}].filter(Boolean).join(" · ")}`,
      empty: 'No alerts reported for this project',
      href: '${item.url || ""}',
    }),
    errors: list({
      primary: '${item.message}',
      secondary: `\${[item.provider, item.environment, item.occurrences && item.occurrences + " times", ${ago('item.created')}].filter(Boolean).join(" · ")}`,
      empty: 'No errors reported for this project',
      href: '${item.link || ""}',
    }),
  },
);

export default uiSchema;
