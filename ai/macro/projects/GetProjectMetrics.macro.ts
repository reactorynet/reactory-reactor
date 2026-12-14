import { MacroComponentDefinition, ChatState } from "@reactory/server-modules/reactory-reactor/ai/openai/types/chat";
import { ReactorProjectService, IReactorProject, IReactorProjectMetrics } from "@reactory/server-modules/reactory-reactor/types/service.types";

export type GetProjectMetricsMacroParams = {
  idOrPath: string;
  startDate?: string;
  endDate?: string;
  format?: "json" | "markdown" | "summary";
}

const cell = (value: unknown) =>
  value === null || value === undefined ? "—" : value instanceof Date ? value.toISOString().split("T")[0] : String(value);

function getMarkdownMetricsTable(metrics: IReactorProjectMetrics[]) {
  return `
| Window end | Commits | Contributors | Active Branches | Total Branches | Last Commit | Teams | Engineers |
|------------|---------|--------------|-----------------|----------------|-------------|-------|-----------|
${metrics.map(m => `| ${new Date(m.date).toLocaleDateString()} | ${cell(m.commits)} | ${cell(m.contributors)} | ${cell(m.activeBranches)} | ${cell(m.totalBranches)} | ${cell(m.lastCommitAt)} | ${cell(m.totalTeams)} | ${cell(m.totalEngineers)} |`).join("\n")}
  `;
}

/** Fields no source records against a project yet; they are null in every row. */
const NOT_MEASURED: (keyof IReactorProjectMetrics)[] = [
  "incidents", "errors", "deployments", "activeDeployments",
  "openPullRequests", "closedPullRequests", "activeTasks", "openedTasks", "closedTasks",
];

/** The sum of a field over the rows that measure it, or null when none does. */
const total = (metrics: IReactorProjectMetrics[], key: keyof IReactorProjectMetrics): number | null => {
  const values = metrics.map(m => m[key]).filter((v): v is number => typeof v === "number");
  return values.length ? values.reduce((sum, v) => sum + v, 0) : null;
};

/** The newest row's value of a field. */
const latest = <K extends keyof IReactorProjectMetrics>(metrics: IReactorProjectMetrics[], key: K) =>
  metrics.length ? metrics[metrics.length - 1][key] ?? null : null;

const GetProjectMetricsMacro = async (
  params: GetProjectMetricsMacroParams,
  chatState: ChatState,  
) => {
  const { context } = chatState;
  const { 
    idOrPath,
    startDate,
    endDate,
    format = "json",
  } = params;

  if (!idOrPath) {
    return {
      success: false,
      error: "idOrPath parameter is required",
      tool: 'getProjectMetrics',
      params: params,
      instructions: `## Get Metrics \u2014 Missing Parameter\n\n**idOrPath** is required.\n\n### Recovery Options:\n- Use \`listProjects\` to find project IDs`
    };
  }

  try {
    context.debug("Starting GetProjectMetricsMacro execution", { params }, "GetProjectMetricsMacro");
    const reactorProjectService = context.getService<ReactorProjectService>("reactor.ReactorProjectService@1.0.0");
    
    if (!reactorProjectService) {
      context.error("ReactorProjectService not found", {}, "GetProjectMetricsMacro");
      return {
        success: false,
        error: "ReactorProjectService is not available",
        tool: 'getProjectMetrics',
        params: params,
        instructions: `## Get Metrics \u2014 Service Unavailable\n\nThe ReactorProjectService is not registered.`
      };
    }

    context.debug("ReactorProjectService retrieved successfully", {}, "GetProjectMetricsMacro");
    
    // First, get the project to verify it exists
    const project = await reactorProjectService.getProject(idOrPath);
    
    if (!project) {
      return {
        success: false,
        error: `Project not found with idOrPath: ${idOrPath}`,
        tool: 'getProjectMetrics',
        params: params,
        instructions: `## Get Metrics \u2014 Project Not Found\n\nNo project matches "${idOrPath}".\n\n### Recovery Options:\n- Use \`listProjects\` to find valid project identifiers`
      };
    }

    context.debug("Project found", { projectId: project.id, projectName: project.name }, "GetProjectMetricsMacro");
    
    // Parse dates
    const end = endDate ? new Date(endDate) : new Date();
    const start = startDate ? new Date(startDate) : new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000); // Default to the last 30 days
    
    // Get project metrics
    const metrics = await reactorProjectService.getProjectMetrics(project, start, end);

    // Store in chat state for AI reference
    chatState.vars.lastProjectMetrics = metrics;

    context.debug("Project metrics retrieved", { 
      projectId: project.id, 
      projectName: project.name,
      metricsCount: metrics.length,
      dateRange: { start: start.toISOString(), end: end.toISOString() }
    }, "GetProjectMetricsMacro");

    if (!metrics || metrics.length === 0) {
      return {
        success: true,
        data: {
          summary: {
            message: `No metrics found for project "${project.name}" in the specified date range`,
            projectId: project.id,
            projectName: project.name,
            dateRange: { start: start.toISOString(), end: end.toISOString() },
            metricsCount: 0
          },
          project: {
            id: project.id,
            name: project.name,
            nameSpace: project.nameSpace,
            version: project.version
          },
          metrics: []
        },
        tool: 'getProjectMetrics',
        params: params,
        format: format,
        instructions: `## Project Metrics \u2014 No Data\n\nNo metrics found for **${project.name}** between ${start.toISOString().split('T')[0]} and ${end.toISOString().split('T')[0]}.\n\n### Suggestions:\n- Try a wider date range with startDate and endDate parameters\n- Verify the project has been generating metrics data`
      };
    }

    // Calculate summary statistics
    const notMeasured = NOT_MEASURED.filter(key => metrics.every(m => m[key] === null || m[key] === undefined));
    const summary = {
      message: `Metrics retrieved for project "${project.name}"`,
      projectId: project.id,
      projectName: project.name,
      dateRange: { start: start.toISOString(), end: end.toISOString() },
      metricsCount: metrics.length,
      activity: {
        commits: total(metrics, "commits"),
        contributors: latest(metrics, "contributors"),
        activeBranches: latest(metrics, "activeBranches"),
        totalBranches: latest(metrics, "totalBranches"),
        lastCommitAt: latest(metrics, "lastCommitAt"),
      },
      people: {
        teams: latest(metrics, "totalTeams"),
        engineers: latest(metrics, "totalEngineers"),
      },
      notMeasured,
    };

    let output;
    switch (format) {
      case "markdown":
        output = `
# Project Metrics: ${project.name}

## Summary
- **Project**: ${project.name} (${project.nameSpace}@${project.version})
- **Date Range**: ${start.toLocaleDateString()} to ${end.toLocaleDateString()}

## Activity
- **Commits**: ${cell(summary.activity.commits)} by ${cell(summary.activity.contributors)} contributors
- **Branches**: ${cell(summary.activity.activeBranches)} active of ${cell(summary.activity.totalBranches)}
- **Last Commit**: ${cell(summary.activity.lastCommitAt)}
- **Teams / Engineers**: ${cell(summary.people.teams)} / ${cell(summary.people.engineers)}
${notMeasured.length ? `\nNot measured yet: ${notMeasured.join(", ")}.\n` : ""}
## Metrics
${getMarkdownMetricsTable(metrics)}
        `;
        break;
      case "summary":
        output = {
          summary,
          project: {
            id: project.id,
            name: project.name,
            nameSpace: project.nameSpace,
            version: project.version
          },
          metrics: metrics.map(m => ({
            date: m.date,
            commits: m.commits,
            contributors: m.contributors,
            activeBranches: m.activeBranches,
            totalBranches: m.totalBranches,
            lastCommitAt: m.lastCommitAt,
            totalTeams: m.totalTeams,
            totalEngineers: m.totalEngineers
          }))
        };
        break;
      default: // json
        output = {
          summary,
          project: {
            id: project.id,
            name: project.name,
            nameSpace: project.nameSpace,
            version: project.version
          },
          metrics
        };
    }

    return {
      success: true,
      data: output,
      tool: 'getProjectMetrics',
      params: params,
      format: format,
      instructions: `
## Project Metrics Results

Retrieved metrics for project: "${project.name}"

### Project Details:
- **Project ID**: ${project.id}
- **Name**: ${project.name}
- **Namespace**: ${project.nameSpace}
- **Version**: ${project.version}

### Date Range:
- **Start Date**: ${start.toLocaleDateString()}
- **End Date**: ${end.toLocaleDateString()}
- **Metrics Entries**: ${metrics.length}

### Activity:
- **Commits**: ${cell(summary.activity.commits)} by ${cell(summary.activity.contributors)} contributors
- **Branches**: ${cell(summary.activity.activeBranches)} active of ${cell(summary.activity.totalBranches)}
- **Last Commit**: ${cell(summary.activity.lastCommitAt)}
- **Teams / Engineers**: ${cell(summary.people.teams)} / ${cell(summary.people.engineers)}
${notMeasured.length ? `\nNot measured yet (no source records them for a project): ${notMeasured.join(", ")}. Do not report these as zero.\n` : ''}
### State Variables Available:
- lastProjectMetrics: The retrieved project metrics

Use this metrics data for project health analysis, trend identification, or performance reporting.
      `
    };
    
  } catch (error) {
    context.error("Error retrieving project metrics", { error, idOrPath }, "GetProjectMetricsMacro");
    return {
      success: false,
      error: `Failed to retrieve project metrics: ${error?.message ?? "Unknown error"}`,
      tool: 'getProjectMetrics',
      params: params,
      instructions: `## Get Metrics \u2014 Error\n\n${error?.message ?? 'Unknown error'}\n\n### Recovery Options:\n- Verify the project exists with \`getProject\`\n- Try a different date range`
    };
  }
};

const GetProjectMetricsMacroDefinition: MacroComponentDefinition<typeof GetProjectMetricsMacro> = {
  name: "GetProjectMetrics",
  nameSpace: "zepz-engineer",
  description: `Retrieves metrics for a specific Reactor project over a specified time period. Returns structured data for AI analysis.`,
  component: GetProjectMetricsMacro,
  version: "1.0.0",
  roles: ["USER"],
  alias: "getProjectMetrics",
  runat: "server",
  icon: "analytics",
  tools: [
    {
      type: "function",
      roles: ["USER"],
      function: {
        icon: "analytics",
        name: "getProjectMetrics",
        description: "Retrieves metrics for a specific Reactor project over a specified time period. Returns structured data for AI analysis.",
        parameters: {
          type: "object",
          properties: {
            idOrPath: {
              type: "string",
              description: "The project ID, FQN, name, or repo path to get metrics for.",
            },
            startDate: {
              type: "string",
              format: "date-time",
              description: "Start date for metrics (ISO string). Defaults to 14 days ago.",
            },
            endDate: {
              type: "string",
              format: "date-time",
              description: "End date for metrics (ISO string). Defaults to current date.",
            },
            format: {
              type: "string",
              enum: ["json", "markdown", "summary"],
              description: "Output format for the results.",
              default: "json"
            }
          },
          required: ["idOrPath"],
        },
      },
    },
  ],
};

export default GetProjectMetricsMacroDefinition; 