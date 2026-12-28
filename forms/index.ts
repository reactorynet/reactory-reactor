import GraphExplorerForm from "./graph/GraphExplorer";
import ExternalSourcesForm from "./externalSources";
import ProjectIndexForm from "./graph/ProjectIndexForm";
import ServiceCatalogForm from "./serviceCatalogue";
import ProjectsHomeForm from "./projects";
import ProjectHomeForm from "./project";
import ReactorProjectsInfoPanelForm from "./projectInfoPanel";
import ReactorProjectDocumentationForm from "./projectDocumentation";
import ReactorProjectOverviewForm from "./projectOverview";
import ReactorProjectMetricsForm from "./projectMetrics";
import ReactorProjectSecurityForm from "./projectSecurity";
import ReactorProjectHistoryForm from "./projectHistory";
import ReactorProjectIncidentsForm from "./projectIncidents";
import ReactorProjectTeamForm from "./projectTeamPanel";
import ReactorProjectDeploymentsForm from "./projectDeployments";
import ReactorProjectActivityForm from "./projectActivity";
import ProviderConfigForm from "./providerConfig";
import AiProvidersGridForm from "./aiProviders";
import AiProviderEditForm from "./aiProviders/edit";
import AiProviderCreateForm from "./aiProviders/create";
import AiModelsGridForm from "./aiModels";
import AiModelEditForm from "./aiModels/edit";
import AiModelCreateForm from "./aiModels/create";
import ReactorAgentGitCommitForm from "./AgentGitCommit";
import UsageDashboardForm from "./UsageDashboard";
import UserBudgetAdminForm from "./UserBudgetAdmin";
import { ToolsGridForm, ToolEditForm } from "./tools";

export default [
  GraphExplorerForm,
  ProjectIndexForm,  
  ServiceCatalogForm,
  ProjectsHomeForm,
  ProjectHomeForm,
  ReactorAgentGitCommitForm,
  ReactorProjectsInfoPanelForm,
  ReactorProjectDocumentationForm,
  ReactorProjectOverviewForm,
  ReactorProjectMetricsForm,
  ReactorProjectSecurityForm,
  ReactorProjectHistoryForm,
  ReactorProjectIncidentsForm,
  ReactorProjectTeamForm,
  ReactorProjectDeploymentsForm,
  ReactorProjectActivityForm,
  ProviderConfigForm,
  AiProvidersGridForm,
  AiProviderEditForm,
  AiProviderCreateForm,
  AiModelsGridForm,
  AiModelEditForm,
  AiModelCreateForm,
  UsageDashboardForm,
  UserBudgetAdminForm,
  ExternalSourcesForm,
  ToolsGridForm,
  ToolEditForm,
];
