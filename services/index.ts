import ReactorVoiceService from './reactor/voice/ReactorVoiceService';
import OpenAIService from "./reactor/providers/OpenAIService";
import GoogleAIService from "./reactor/providers/GoogleAIService";
import AnthropicService from "./reactor/providers/AnthropicService";
import OllamaAIService from "./reactor/providers/OllamaAIService";
import AWSBedrockService from "./reactor/providers/AWSBedrockService";
import PersonaService from "./reactor/AIPersonaProvider";
import ReactorConversationService from "./reactor/ReactorConversationService";
import ReactorCapabilityService from "./reactor/ReactorCapabilityService";
import ReactorMessageProcessingService from "./reactor/ReactorMessageProcessingService";
import ReactorProviderService from "./reactor/ReactorProviderService";
import ReactorAIUsageService from "./reactor/ReactorAIUsageService";import ReactorUsageAnalyticsService from "./reactor/ReactorUsageAnalyticsService";import SystemGraphManager from "./SystemGraphManager";
import ReactorProjectService from './ReactorProjectService';
import ReactorProjectRecordService from './ReactorProjectRecordService';
import ReactorMacroService from "./reactor/providers/ReactorMacroService";
import { 
  JavaProjectProcessor,
  TSqlProjectProcessor,
  CSharpProjectProcessor,
  NodeJSProjectProcessor,
  ReactNativeProjectProcessor,
  PythonProjectProcessor,
  BackStageProjectProcessor,
  FileProjectProcessor,
  MarkdownProjectProcessor
} from './SystemGraphProjectProviders';
import JiraGraphProvider from "./ReactorGraphProviders/Jira/JiraGraphProvider";
import DatabaseGraphProvider from "./ReactorGraphProviders/Database/DatabaseGraphProvider";
import DocumentChunkingService from "./reactor/DocumentChunkingService";
import { StreamingSessionManager } from "./reactor/StreamingSessionManager";
import { StreamingTransportManager } from "./reactor/StreamingTransportManager";
import { ShellSessionManager } from "./reactor/ShellSessionManager";
import MCPRegistryService from "./mcp/MCPRegistryService";
import ReactorPlaywrightService from "./playwright/ReactorPlaywrightService";
import ReactorChromeBridgeService from "./chrome/ReactorChromeBridgeService";
import PersonaLoaderService from "@reactory/server-modules/reactory-reactor/ai/persona/loader/persona-loader";
// Durable agent continuation (REACTORY-302016408). Registered like every other
// reactor service; `lifeCycle` stays at the decorator default (`instance`) so the
// wake path holds the workflow instance's own identity.
import AgentContinuationService from "./reactor/AgentContinuationService";
import WorkflowProgrammeService from "./reactor/WorkflowProgrammeService";
import TrackerAdapterRouter from "./reactor/tracker/TrackerAdapterRouter";
import SupportTrackerAdapter from "./reactor/tracker/SupportTrackerAdapter";
import ToolConfigService from "./reactor/ToolConfigService";

export default [
  ReactorMacroService,
  PersonaLoaderService,
  ReactorConversationService,
  ReactorCapabilityService,
  ReactorVoiceService,
  ReactorMessageProcessingService,
  ReactorProviderService,
  ReactorAIUsageService,
  ReactorUsageAnalyticsService,
  OpenAIService,
  PersonaService,
  GoogleAIService,
  AnthropicService,
  OllamaAIService,
  AWSBedrockService,
  ReactorProjectService,
  ReactorProjectRecordService,
  SystemGraphManager,
  JavaProjectProcessor,
  TSqlProjectProcessor,
  CSharpProjectProcessor,
  NodeJSProjectProcessor,
  ReactNativeProjectProcessor,
  PythonProjectProcessor,
  BackStageProjectProcessor,
  FileProjectProcessor,
  JiraGraphProvider,
  DatabaseGraphProvider,
  DocumentChunkingService,
  MCPRegistryService,
  StreamingSessionManager,
  StreamingTransportManager,
  ShellSessionManager,
  ReactorPlaywrightService,
  ReactorChromeBridgeService,
  MarkdownProjectProcessor,
  // Dependency-graph programme reconciler (REACTORY-302016408).
  WorkflowProgrammeService,
  // Tracker router for the shared AI engineering child (reactor.ProcessAIWorkItem).
  TrackerAdapterRouter,
  SupportTrackerAdapter,
  AgentContinuationService,
  // Tool execution-environment + override configuration (tools.yaml + database).
  ToolConfigService,
];
