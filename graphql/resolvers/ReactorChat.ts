import { recoverOrphanThinkingTurn, getThinkingTurnLock } from '../../services/reactor/thinkingTurnLock';
import { getThinkingPreference, getEffectiveThinking, setThinkingPreference } from '../../services/reactor/thinkingPreferences';
import type { ThinkingPreference } from '../../services/reactor/thinking';
import type { LanguagePreference } from '../../services/reactor/language/responseLanguage';
import type ReactorVoiceService from '../../services/reactor/voice/ReactorVoiceService';
import {
  mutation,
  query,
  resolver,
  property,
} from "@reactory/server-core/models/graphql/decorators/resolver";
import { IReactorConversationsService } from "@reactory/server-modules/reactory-reactor/types/service.types";
import { ReactorProviderConfig } from "@reactory/server-modules/reactory-reactor/types/model.types";
import { ObjectId } from "mongodb";
import { ChatSessionResourceManager } from "@reactory/server-modules/reactory-reactor/services/reactor/ChatSessionResourceManager";
import {
  type ChatState,
  MacroComponentDefinition,
  MacroToolDefinition,
  ToolApprovalMode,
} from "@reactory/server-modules/reactory-reactor/ai/openai/types/chat";
import ApiError from "@reactory/server-core/exceptions";
import Reactory from "@reactorynet/reactory-core";
import logger from "@reactory/server-core/logging";
import ReactorConversationModel, { type ReactorConversation } from "@reactory/server-modules/reactory-reactor/models/ReactorChatState";
import { PromptMergeStrategy, StreamingMode } from "@reactory/server-modules/reactory-reactor/services/reactor/types/streaming.types";
import ReactorConversationService from "@reactory/server-modules/reactory-reactor/services/reactor/ReactorConversationService";
import resolveImageUrls from "@reactory/server-modules/reactory-reactor/utils/resolveImageUrls";
import {
  evaluateMacroPolicy,
  evaluateToolPolicy,
  toolPolicyFromContext,
} from "@reactory/server-modules/reactory-reactor/services/reactor/sessionToolPolicy";

@resolver
class ReactorChatResolver {
  resolver: any;

  @query("ReactorThinkingTurnLock")
  async ReactorThinkingTurnLock(_: any, args: { chatSessionId: string }, context: Reactory.Server.IReactoryContext) {
    return getThinkingTurnLock(context, args.chatSessionId);
  }

  @mutation("ReactorRecoverThinkingTurn")
  async ReactorRecoverThinkingTurn(_: any, args: { chatSessionId: string; expectedToken: string }, context: Reactory.Server.IReactoryContext) {
    return recoverOrphanThinkingTurn(context, args.chatSessionId, args.expectedToken);
  }

  @query("ReactorEffectiveThinking")
  async ReactorEffectiveThinking(_: any, args: { chatSessionId: string; providerId: string; modelId: string }, context: Reactory.Server.IReactoryContext) {
    return getEffectiveThinking(context, args.chatSessionId, args.providerId, args.modelId);
  }

  @query("ReactorThinkingPreference")
  async ReactorThinkingPreference(_: any, args: { chatSessionId: string; providerId: string; modelId: string }, context: Reactory.Server.IReactoryContext) {
    return getThinkingPreference(context, args.chatSessionId, args.providerId, args.modelId);
  }

  @mutation("ReactorSetThinkingPreference")
  async ReactorSetThinkingPreference(_: any, args: { chatSessionId: string; providerId: string; modelId: string; preference: ThinkingPreference }, context: Reactory.Server.IReactoryContext) {
    return setThinkingPreference(context, args.chatSessionId, args.providerId, args.modelId, args.preference);
  }


  @query("ReactorConversations")
  async ReactorConversations(
    _: any,
    args: {
      filter?: {
        personaId?: string;
        modelId?: string;
        search?: string;
        limit?: number;
        offset?: number;
        /** Scopes the listing to conversations of a single use case. */
        use_case?: string;
        /** Scopes the listing to conversations carrying all of these edges. */
        edges?: { name: string; value: string; edge_type: string }[];
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    return await conversationService.getConversations(args.filter || {});
  }

  @query("ReactorConversation")
  async ReactorConversation(
    _: any,
    args: {
      id: string;
      loadOptions?: {
        showAllFiles?: boolean;
        historyLimit?: number;
        before?: string;
        includeToolMessages?: boolean;
        includeArchived?: boolean;
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.id) {
      throw new ApiError("InvalidInputError", {
        message: "Conversation ID is required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Ensure you provide a valid conversation ID",
      });
    }
    try {
      const conversationService =
        context.getService<IReactorConversationsService>(
          "reactor.ReactorConversationService@1.0.0"
        );
      const conversation = await conversationService.getChatSession({
        id: args.id,
        // Always supply load options so the read is windowed; the service
        // applies the default limit (100) when historyLimit is omitted.
        loadOptions: args.loadOptions ?? {},
      });

      if (!conversation) {
        throw new ApiError("NotFoundError", {
          message: `Conversation with ID ${args.id} not found`,
          code: "NOT_FOUND",
          timestamp: new Date(),
          recoverable: false,
          suggestion:
            "Check if the conversation ID is correct or if you have access to it",
        });
      }
      let chatState: Partial<ChatState> & {
        __typename: "ReactorChatState";
        historyWindow?: any;
        __includeToolMessages?: boolean;
      } = {
        __typename: "ReactorChatState",
        id: args.id,
        personaId: conversation.personaId,
        modelId: conversation.modelId,
        providerId: conversation.providerId,
        title: (conversation as any).title ?? null,
        summary: (conversation as any).summary ?? null,
        tags: (conversation as any).tags ?? [],
        icon: (conversation as any).icon ?? null,
        color: (conversation as any).color ?? null,
        user: {
          __typename: "User",
          _id: conversation.user?._id?.toString(),
          id: conversation.user?.id || conversation.user?._id?.toString(),
          firstName: conversation.user?.firstName || "Unknown User",
          lastName: conversation.user?.lastName,
        },
        history: (conversation.history || []).map((entry: any) => {
          const plain = typeof entry.toObject === 'function' ? entry.toObject() : entry;
          return {
            ...plain,
            images: resolveImageUrls(plain.images),
            // Mongo history items never carried an archived flag; the embedded
            // array *is* the active transcript. Default it so the field is
            // coherent whichever source answered, and so the client can rely on
            // it being a boolean rather than null.
            archived: !!plain.archived,
            archivedReason: plain.archivedReason ?? null,
          };
        }),
        vars: conversation.vars || {},
        created: conversation.created,
        updated: conversation.updated,
        processing: !!conversation.processing,
        toolApprovalMode:
          conversation.toolApprovalMode || ToolApprovalMode.PROMPT,
        tools: conversation?.tools || [],
        macros: conversation?.macros || [],
        tokenCount: conversation.tokenCount,
        maxTokens: conversation.maxTokens,  
        files: conversation.files || [],
        pinnedFolders: (conversation as any).pinnedFolders || [],
        sidePanelState: conversation.sidePanelState || null,
        // Window metadata describing the slice of history returned above.
        historyWindow: (conversation as any).historyWindow ?? null,
        // Internal (non-schema) flag consumed by the history property resolver:
        // tool-role messages are correlated onto their assistant message and
        // then dropped unless the caller explicitly asks for them.
        __includeToolMessages: !!args.loadOptions?.includeToolMessages,
      };

      return chatState;
    } catch (error) {
      return {
        __typename: "ReactorErrorResponse",
        code: "CONVERSATION_LOAD_ERROR",
        message: error.message || "Error loading conversation",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Check if the conversation ID is correct and you have permission to access it",
      }
    }
  }


  @query("ReactorConversationHistory")
  async ReactorConversationHistory(
    _: any,
    args: {
      id: string;
      before?: string;
      limit?: number;
      includeArchived?: boolean;
    },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.id) {
      throw new ApiError("InvalidInputError", {
        message: "Conversation ID is required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Ensure you provide a valid conversation ID",
      });
    }

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );

    const page = await conversationService.getConversationHistoryPage({
      id: args.id,
      before: args.before,
      limit: args.limit,
      includeArchived: args.includeArchived === true,
    });

    return {
      id: page.id,
      items: (page.items || []).map((entry: any) => {
        const plain = typeof entry.toObject === 'function' ? entry.toObject() : entry;
        return {
          ...plain,
          images: resolveImageUrls(plain.images),
          archived: !!plain.archived,
          archivedReason: plain.archivedReason ?? null,
        };
      }),
      window: page.window,
    };
  }

  /**
   * Archived (displaced) messages for the "earlier, compacted" expander.
   * Returns only archived items, oldest first, unanchored.
   */
  @query("ReactorConversationArchivedHistory")
  async ReactorConversationArchivedHistory(
    _: any,
    args: { id: string; limit?: number },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.id) {
      throw new ApiError("InvalidInputError", {
        message: "Conversation ID is required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Ensure you provide a valid conversation ID",
      });
    }

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );

    const page = await conversationService.getArchivedHistoryPage({
      id: args.id,
      limit: args.limit,
    });

    return {
      id: page.id,
      items: (page.items || []).map((entry: any) => {
        const plain = typeof entry.toObject === 'function' ? entry.toObject() : entry;
        return {
          ...plain,
          images: resolveImageUrls(plain.images),
          archived: plain.archived !== false,
          archivedReason: plain.archivedReason ?? null,
        };
      }),
      window: page.window,
    };
  }

  @mutation("ReactorRateMessage")
  async ReactorRateMessage(
    _: any,
    args: { chatSessionId: string; messageId: string; rating: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<any> {
    const conversationService = context.getService(
      "core.ReactorConversationService@1.0.0"
    ) as unknown as ReactorConversationService;
    return await conversationService.rateMessage(args.chatSessionId, args.messageId, args.rating);
  }

  @mutation("ReactorStartChatSession")
  async ReactorStartChatSession(
    _: any,
    args: {
      initSession: {
        language?: string;
        languagePreference?: LanguagePreference;
        personaId: string;
        message: string;
        systemPrompt: string;
        streamingMode: StreamingMode;
        promptMergeStrategy: PromptMergeStrategy;
        toolApprovalMode: ToolApprovalMode;
        macros: Partial<MacroComponentDefinition<unknown>>;
        tools: Partial<MacroToolDefinition>[];
        contextFromSessionId?: string;
        /** What the conversation is for; scopes resuming and listing. */
        use_case?: string;
        /** Links from this conversation to a workflow, content item or chat. */
        edges?: { name: string; value: string; edge_type: string }[];
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    return await conversationService.startChatSession(args.initSession);
  }


  @mutation("ReactorSystemPromptPatch")
  async ReactorSystemPromptPatch(
    _: any,
    args: { chatSessionId: string; systemPrompt: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<any> {
    const conversationService = context.getService(
      "core.ReactorConversationService@1.0.0"
    ) as unknown as ReactorConversationService;
    return await conversationService.patchSystemPrompt(args.chatSessionId, args.systemPrompt);
  }

  @mutation("ReactorSetChatToolApprovalMode")
  async ReactorSetChatToolApprovalMode(
    _: any,
    args: { chatSessionId: string; mode: ToolApprovalMode },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.chatSessionId || !args.mode) {
      throw new ApiError("InvalidInputError", {
        message: "chatSessionId and toolApprovalMode are required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
      });
    }

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    try {
      return await conversationService.setChatToolApprovalMode(
        args.chatSessionId,
        args.mode
      );
    } catch (error) {
      throw new ApiError("ChatToolApprovalModeError", {
        message: error.message || "Error setting chat tool approval mode",
        code: "CHAT_TOOL_APPROVAL_MODE_ERROR",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Check if the chat session exists and you have permission to modify it",
      });
    }
  }

  @mutation("ReactorUpdateChatTools")
  async ReactorUpdateChatTools(
    _: any,
    args: { chatSessionId: string; toolNames: string[] },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.chatSessionId || !args.toolNames) {
      throw new ApiError("InvalidInputError", {
        message: "chatSessionId and toolNames are required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
      });
    }

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    try {
      return await conversationService.updateChatTools(
        args.chatSessionId,
        args.toolNames
      );
    } catch (error) {
      throw new ApiError("ChatUpdateToolsError", {
        message: error.message || "Error updating chat tools",
        code: "CHAT_UPDATE_TOOLS_ERROR",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Check if the chat session exists and you have permission to modify it",
      });
    }
  }

  @mutation("ReactorSetChatModelProvider")
  async ReactorSetChatModelProvider(
    _: any,
    args: { chatSessionId: string; modelId?: string; providerId?: string },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.chatSessionId) {
      throw new ApiError("InvalidInputError", {
        message: "chatSessionId is required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
      });
    }
    if (!args.modelId && !args.providerId) {
      throw new ApiError("InvalidInputError", {
        message: "At least one of modelId or providerId must be provided",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
      });
    }

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    try {
      const chatState = await conversationService.setChatModelProvider(
        args.chatSessionId,
        args.modelId,
        args.providerId
      );

      // Build the payload explicitly, as ReactorUpdateChatData does. The service returns a
      // Mongoose document, and spreading one copies only its internals: every field came back
      // empty and the client reported "The server did not confirm the model selection".
      const source: any =
        chatState && typeof chatState.toObject === 'function'
          ? chatState.toObject()
          : chatState || {};

      return {
        __typename: "ReactorChatState",
        id: source._id?.toString?.() ?? source.id ?? args.chatSessionId,
        personaId: source.personaId,
        modelId: source.modelId,
        providerId: source.providerId,
        maxTokens: source.maxTokens,
        tokenCount: source.tokenCount,
      };

    } catch (error) {
      return {
        __typename: "ReactorErrorResponse",
        code: "SET_MODEL_PROVIDER_ERROR",
        message: error.message || "Error setting model/provider",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Check if the chat session exists and you have permission to modify it",
      };
    }
  }

  @mutation("ReactorSetSidePanelState")
  async ReactorSetSidePanelState(
    _: any,
    args: { chatSessionId: string; sidePanelState: any },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.chatSessionId || !args.sidePanelState) {
      throw new ApiError("InvalidInputError", {
        message: "chatSessionId and sidePanelState are required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
      });
    }

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    try {
      return await conversationService.setSidePanelState(
        args.chatSessionId,
        args.sidePanelState
      );
    } catch (error) {
      throw new ApiError("SidePanelStateError", {
        message: error.message || "Error saving side panel state",
        code: "SIDE_PANEL_STATE_ERROR",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Check if the chat session exists and you have permission to modify it",
      });
    }
  }

  @mutation("ReactorUpdateChatData")
  async ReactorUpdateChatData(
    _: any,
    args: {
      chatSessionId: string;
      input: {
        title?: string;
        summary?: string;
        tags?: string[];
        icon?: string;
        color?: string;
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.chatSessionId || !args.input) {
      throw new ApiError("InvalidInputError", {
        message: "chatSessionId and input are required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
      });
    }

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );

    try {
      const chatState: any = await conversationService.updateChatData(
        args.chatSessionId,
        args.input
      );

      // Build the payload explicitly. `updateChatData` may return a Mongoose
      // document, and spreading one yields only its internals — the client
      // would then read every field as undefined and show a stale value until
      // it refetched.
      const source: any =
        chatState && typeof chatState.toObject === 'function'
          ? chatState.toObject()
          : chatState || {};

      return {
        __typename: "ReactorChatState",
        id: source.id ?? source._id?.toString?.() ?? args.chatSessionId,
        title: source.title ?? null,
        summary: source.summary ?? null,
        tags: source.tags ?? [],
        icon: source.icon ?? null,
        color: source.color ?? null,
      };
    } catch (error) {
      return {
        __typename: "ReactorErrorResponse",
        code: "UPDATE_CHAT_DATA_ERROR",
        message: error.message || "Error updating chat data",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Check if the chat session exists and you have permission to modify it",
      };
    }
  }

  @mutation("ReactorSetChatMaxToolIterations")
  async ReactorSetChatMaxToolIterations(
    _: any,
    args: { chatSessionId: string; maxToolIterations: number },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.chatSessionId || !args.maxToolIterations) {
      throw new ApiError("InvalidInputError", {
        message: "chatSessionId and maxToolIterations are required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
      });
    }

    if (args.maxToolIterations < 1) {
      throw new ApiError("InvalidInputError", {
        message: "maxToolIterations must be at least 1",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
      });
    }

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    try {
      return await conversationService.setChatMaxToolIterations(
        args.chatSessionId,
        args.maxToolIterations
      );
    } catch (error) {
      throw new ApiError("ChatMaxToolIterationsError", {
        message: error.message || "Error setting max tool iterations",
        code: "CHAT_MAX_TOOL_ITERATIONS_ERROR",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Check if the chat session exists and you have permission to modify it",
      });
    }
  }

  @mutation("ReactorContinueToolExecution")
  async ReactorContinueToolExecution(
    _: any,
    args: {
      chatSessionId: string;
      personaId: string;
      maxToolIterations?: number;
      streamingMode?: StreamingMode;
    },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.chatSessionId || !args.personaId) {
      throw new ApiError("InvalidInputError", {
        message: "chatSessionId and personaId are required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
      });
    }

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    try {
      return await conversationService.continueToolExecution(
        args.chatSessionId,
        args.personaId,
        args.maxToolIterations,
        args.streamingMode
      );
    } catch (error) {
      throw new ApiError("ContinueToolExecutionError", {
        message: error.message || "Error continuing tool execution",
        code: "CONTINUE_TOOL_EXECUTION_ERROR",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Check if the chat session has pending tool calls and you have permission",
      });
    }
  }

  @mutation("ReactorInterruptToolExecution")
  async ReactorInterruptToolExecution(
    _: any,
    args: {
      chatSessionId: string;
      personaId: string;
      reason?: string;
    },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.chatSessionId || !args.personaId) {
      throw new ApiError("InvalidInputError", {
        message: "chatSessionId and personaId are required",
        code: "INVALID_INPUT",
        timestamp: new Date(),
        recoverable: true,
      });
    }

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    try {
      return await conversationService.interruptToolExecution(
        args.chatSessionId,
        args.personaId,
        args.reason
      );
    } catch (error) {
      throw new ApiError("InterruptToolExecutionError", {
        message: error.message || "Error interrupting tool execution",
        code: "INTERRUPT_TOOL_EXECUTION_ERROR",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Check if the chat session exists and you have permission to modify it",
      });
    }
  }

  @property("ReactorChatState", "id")
  async ReactorChatStateId(
    chatState: ReactorConversation | ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {

    if ((chatState as ChatState).__typename === "ReactorChatState" && 
    (chatState as ChatState).id) {
      return (chatState as ChatState).id;
    }

    if ((chatState as ReactorConversation)._id) {
      return (chatState as ReactorConversation)._id.toString();
    }
        
    throw new ApiError("InvalidInputError", {
      message: "Chat state ID is required",
      code: "INVALID_INPUT",
      timestamp: new Date(),
      recoverable: true,
    });    
  }

  @property("ReactorChatState", "user")
  async ReactorChatStateUser(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    if (!chatState?.user) {
      return null;
    }

    if (typeof chatState?.user === "string" && ObjectId.isValid(chatState?.user)) {
      return await context.getService<Reactory.Service.IReactoryUserService>("user.UserService@1.0.0").findUserById(chatState?.user);      
    }

    if (typeof chatState?.user === "object" && chatState?.user instanceof ObjectId) {
      return await context.getService<Reactory.Service.IReactoryUserService>("user.UserService@1.0.0").findUserById(chatState?.user.toString());
    }

    return chatState?.user;
  }

  /**
   * Property resolver for ReactorChatState.history
   * 
   * Enriches assistant messages that contain tool_calls with correlated
   * tool_results and tool_errors from subsequent role:"tool" messages in
   * the conversation history. This ensures the client receives the complete
   * execution state for each tool call when loading a session, rather than
   * seeing them as perpetually "running".
   * 
   * The correlation is done by matching tool_call_id on tool-role messages
   * to the id on each tool call in the assistant message.
   */
  @property("ReactorChatState", "history")
  async ReactorChatStateHistory(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    const history = chatState?.history;
    if (!history || !Array.isArray(history) || history.length === 0) {
      return [];
    }

    // Build a lookup map: tool_call_id -> tool role message(s)
    // These are the result messages created by executeMacro/executeTool
    const toolResultsByCallId = new Map<string, any>();
    for (const msg of history) {
      const plain = typeof msg.toObject === 'function' ? msg.toObject() : msg;
      if (plain.role === 'tool' && plain.tool_call_id) {
        toolResultsByCallId.set(plain.tool_call_id, plain);
      }
    }

    // Enrich assistant messages that have tool_calls
    const enriched = history.map((msg: any) => {
      // Convert Mongoose subdocuments to plain JS objects so that
      // spread and GraphQL field resolution work correctly.
      const plainMsg = typeof msg.toObject === 'function' ? msg.toObject() : msg;

      // Only process assistant messages that have tool_calls
      if (plainMsg.role !== 'assistant' || !Array.isArray(plainMsg.tool_calls) || plainMsg.tool_calls.length === 0) {
        return plainMsg;
      }

      const correlatedResults: any[] = [];
      const correlatedErrors: any[] = [];

      // For each tool call, find the matching tool result message
      const enrichedToolCalls = plainMsg.tool_calls.map((tc: any) => {
        const plainTc = typeof tc.toObject === 'function' ? tc.toObject() : tc;
        const callId = plainTc.id;
        const toolResultMsg = callId ? toolResultsByCallId.get(callId) : null;

        let status = 'pending';
        if (toolResultMsg) {
          // Check if this is an error result
          const content = toolResultMsg.content || '';
          const hasErrorInContent = typeof content === 'string' && content.startsWith('Error executing tool');
          const hasToolErrors = Array.isArray(toolResultMsg.tool_errors) && toolResultMsg.tool_errors.length > 0;

          if (hasErrorInContent || hasToolErrors) {
            status = 'error';
            correlatedErrors.push({
              id: callId,
              name: toolResultMsg.tool_name || plainTc.function?.name,
              error: hasToolErrors 
                ? toolResultMsg.tool_errors.map((e: any) => e.message || JSON.stringify(e)).join('; ')
                : content,
              timestamp: toolResultMsg.timestamp,
            });
          } else {
            status = 'success';
            // Extract result from tool_results array on the tool message
            const resultEntry = Array.isArray(toolResultMsg.tool_results) 
              ? toolResultMsg.tool_results.find((r: any) => r.id === callId)
              : null;
            
            correlatedResults.push({
              id: callId,
              name: toolResultMsg.tool_name || plainTc.function?.name || resultEntry?.name,
              content: resultEntry?.result ?? resultEntry?.content ?? toolResultMsg.content,
              timestamp: toolResultMsg.timestamp,
            });
          }
        }

        return {
          ...plainTc,
          id: callId || plainTc.id,
          type: plainTc.type || 'function',
          function: plainTc.function ? {
            name: plainTc.function.name,
            arguments: typeof plainTc.function.arguments === 'string' 
              ? plainTc.function.arguments 
              : JSON.stringify(plainTc.function.arguments),
          } : null,
          status,
        };
      });

      return {
        ...plainMsg,
        tool_calls: enrichedToolCalls,
        tool_results: [
          ...(Array.isArray(plainMsg.tool_results) ? plainMsg.tool_results.filter((r: any) => r?.id && r?.name) : []),
          ...correlatedResults,
        ],
        tool_errors: [
          ...(Array.isArray(plainMsg.tool_errors) ? plainMsg.tool_errors : []),
          ...correlatedErrors,
        ],
      };
    });

    // Tool-role messages exist only to carry a result for correlation. Once the
    // result is folded onto the issuing assistant message they are dead weight
    // over the wire, and the UI filters them out anyway, so drop them unless
    // the caller explicitly opted in.
    if ((chatState as any)?.__includeToolMessages) {
      return enriched;
    }

    return enriched.filter((msg: any) => msg?.role !== "tool");
  }

  @property("ReactorChatState", "tools")
  async ReactorChatStateTools(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    if (!chatState || !chatState.tools || chatState.tools.length === 0) {
      return [];
    }

    const toolDefinitions: MacroToolDefinition[] = [];
    const policy = toolPolicyFromContext(context, { macros: chatState.macros || [] });

    chatState.tools.forEach((tool) => {
      const verdict = evaluateToolPolicy(tool as any, policy);
      if (verdict.allowed) toolDefinitions.push(tool);
    });

    return toolDefinitions;
  }

  @property("ReactorChatState", "macros")
  async ReactorChatStateMacros(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    if (!chatState || !chatState.macros || chatState.macros.length === 0) {
      return [];
    }
    const macroDefinitions: MacroComponentDefinition<unknown>[] = [];
    const policy = toolPolicyFromContext(context);
    chatState.macros.forEach((macro) => {
      const verdict = evaluateMacroPolicy(macro as any, policy);
      if (verdict.allowed) macroDefinitions.push(macro);
    });
    return macroDefinitions;
  }

  /**
   * Property resolver for ReactorChatState.systemPrompt
   *
   * Returns the prompt the model actually receives: the content of the first
   * system message in the history. Sessions that have not had their system
   * message materialised yet fall back to the persona prompt so the debug
   * inspector still has something to show.
   */
  @property("ReactorChatState", "systemPrompt")
  async ReactorChatStateSystemPrompt(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    const history = chatState?.history;
    if (Array.isArray(history)) {
      const systemMessage = history.find((msg: any) => msg?.role === "system");
      if (systemMessage?.content) {
        return typeof systemMessage.content === "string"
          ? systemMessage.content
          : JSON.stringify(systemMessage.content);
      }
    }

    return (chatState as any)?.persona?.persona ?? null;
  }

  @property("ReactorChatState", "tokenCount")
  async ReactorChatStateTokenCount(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    return chatState?.tokenCount || 0;
  }

  @property("ReactorChatState", "maxTokens")
  async ReactorChatStateMaxTokens(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    return chatState?.maxTokens || 256000;
  }

  @property("ReactorChatState", "tokenPressure")
  async ReactorChatStateTokenPressure(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {

    if (!chatState?.tokenCount || !chatState?.maxTokens) {
      return 0;
    }
    // get the presure from the tokenCount and maxTokens
    const tokenPressure = chatState?.tokenCount / chatState?.maxTokens;
    return tokenPressure || 0;
  }

  @property("ReactorChatState", "files")
  async ReactorChatStateFiles(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    if (!chatState?.id) {
      return [];
    }

    if (chatState?.files && chatState?.files.length > 0) {
      return chatState.files;
    }
    return [];
  }

  @property("ReactorChatState", "folders")
  async ReactorChatStateFolders(
    chatState: ChatState & { pinnedFolders?: { name: string; path: string }[] },
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    return chatState?.pinnedFolders || [];
  }

  @property("ReactorChatState", "chats")
  async ReactorChatStateChats(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    if (!chatState?.id) return [];
    if (!context?.user || context.user.anon) return [];
    const children = await ReactorConversationModel.find({
      parentSessionId: chatState.id.toString(),
      user: context.user?._id ?? context.user,
    }).lean().exec();
    return children.map(c => ({
      __typename: "ReactorChatState" as const,
      ...c,
      id: c._id?.toString(),
    }));
  }

  @property("ReactorChatState", "active")
  async ReactorChatStateActive(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    try {
      const conversationService = context.getService<any>(
        "reactor.ReactorConversationService@1.0.0"
      );
      if (!conversationService || !chatState?.id) return false;
      const sseSessionId = conversationService.streamingSessionManager.getSessionId(chatState.id);
      if (!sseSessionId) return false;
      const hasTransport = await conversationService.streamingTransportManager.hasTransport(sseSessionId);
      return !!hasTransport;
    } catch {
      return false;
    }
  }

  @property("ReactorChatState", "processing")
  async ReactorChatStateProcessing(
    chatState: ChatState,
    _: any,
    context: Reactory.Server.IReactoryContext
  ) {
    if ((chatState as any).processing !== undefined) return !!(chatState as any).processing;
    if (!chatState?.id) return false;
    try {
      const conv = await ReactorConversationModel.findById(chatState.id).select('processing').lean().exec();
      return !!conv?.processing;
    } catch {
      return false;
    }
  }

  @mutation("ReactorSendMessage")
  async ReactorSendMessage(
    _: any,
    args: {
      message: {
        language?: string;
        languagePreference?: LanguagePreference;
        message: string;
        personaId: string;
        chatSessionId?: string;
        streamingMode: StreamingMode;
        role?: string;
        tool_call_id?: string;
        modelId?: string;
        providerId?: string;
        continueAfterTools?: boolean;
        images?: string[];
        providerAuthOverride?: {
          apiKey?: string;
          endpoint?: string;
          organization?: string;
          deploymentName?: string;
          apiVersion?: string;
        };
        providerConfig?: ReactorProviderConfig;
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    if (
      !args ||
      !args.message ||
      (!args.message.continueAfterTools && args.message.message !== "" && !args.message.message) ||
      !args.message.personaId
    ) {
      return {
        __typename: "ReactorErrorResponse",
        code: "INVALID_INPUT",
        message: "Missing required message parameters",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Ensure you provide personaId and message content",
      };
    }

    try {
      const conversationService =
        context.getService<IReactorConversationsService>(
          "reactor.ReactorConversationService@1.0.0"
        );
      return await conversationService.sendMessage({
        personaId: args.message.personaId,
        chatSessionId: args.message.chatSessionId,
        message: args.message.message || '',
        language: args.message.language,
        languagePreference: args.message.languagePreference,
        streamingMode: args.message.streamingMode,
        role: args.message.role,
        tool_call_id: args.message.tool_call_id,
        modelId: args.message.modelId,
        providerId: args.message.providerId,
        continueAfterTools: args.message.continueAfterTools,
        images: args.message.images,
        providerAuthOverride: args.message.providerAuthOverride,
        providerConfig: args.message.providerConfig,
      });
    } catch (error) {
      return {
        __typename: "ReactorErrorResponse",
        code: "MESSAGE_PROCESSING_ERROR",
        message: error.message || "Error processing message",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Try rephrasing your message or check your network connection",
      };
    }
  }

  @mutation("ReactorAttachFile") 
  async ReactorAttachFile(
    _: any,
    args: { file: Reactory.Service.IFile; chatSessionId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!args || !args.file) {
      return {
        __typename: "ReactorErrorResponse",
        code: "INVALID_INPUT",
        message: "Missing required file parameters",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Ensure you provide a file",
      };
    }

    const params = {
      file: args.file,      
      chatSessionId: args.chatSessionId,
    };

    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );

    const conversation = await conversationService.getChatSession({ id: args.chatSessionId });
    
    const fileService: Reactory.Service.IReactoryFileService = context.getService('core.ReactoryFileService@1.0.0') as Reactory.Service.IReactoryFileService;
            //upload the file and associate with the workload package
    logger.debug(`Uploading File using Reactory File Service`, { filename: params.file.filename });

    let fileModel = await fileService.uploadFile({
      file: params.file,
      filename: params.file.filename,
      uploadContext: `reactor_chat_file::${params.chatSessionId}`,
      isUserSpecific: true,
      rename: false,
      catalog: true,
      virtualPath: `chats/${conversation.personaId}/${params.chatSessionId}`
    });

    
    
    if (!fileModel) {
      return {
        __typename: "ReactorErrorResponse",
        code: "FILE_UPLOAD_ERROR",
        message: "Failed to upload file",
        timestamp: new Date(),
        recoverable: false,
        suggestion: "Check the file format and size, or try again later",
      };
    }

    try {
      return await conversationService.attachFiles({
        files: [fileModel],        
        chatSessionId: params.chatSessionId,
      });
    } catch (error) {
      return {
        __typename: "ReactorErrorResponse",
        code: "FILE_ATTACHMENT_ERROR",
        message: error.message || "Error attaching file to chat session",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Ensure the chat session exists and you have permission to attach files",
      };
    }
    
  }
  
  @mutation("ReactorAttachImage")
  async ReactorAttachImage(
    _: any,
    args: { image: string; personaId: string; chatSessionId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    return await conversationService.attachImage(args);
  }

  @mutation("ReactorCompactConversation")
  async ReactorCompactConversation(
    _: any,
    args: { chatSessionId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    return await conversationService.compactConversation(args.chatSessionId);
  }

  @mutation("ReactorDeleteChatSession")
  async ReactorDeleteChatSession(
    _: any,
    args: { id: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    return await conversationService.deleteChatSession(args);
  }

  @mutation("ReactorDeleteToolCall")
  async ReactorDeleteToolCall(
    _: any,
    args: { chatSessionId: string; toolCallId: string; messageId?: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<boolean> {
    const conversationService =
      context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );
    return await conversationService.deleteToolCall(
      args.chatSessionId,
      args.toolCallId,
      args.messageId
    );
  }

  @mutation("ReactorAskQuestionAudio")
  async ReactorAskQuestionAudio(
    _: any,
    args: { audio: any; personaId?: string; chatSessionId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    try {
      // Use the SpeechService for transcription instead of provider-specific speech2Text
      const speechService = context.getService('speech.SpeechService@1.0.0') as any;

      // The audio comes as a GraphQL Upload — read the stream into a Buffer
      const audioFile = await args.audio;
      const chunks: Buffer[] = [];
      const stream = audioFile.createReadStream();
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const audioBuffer = Buffer.concat(chunks);

      // Transcribe audio to text
      const transcription = await speechService.transcribe(audioBuffer);
      const text = transcription.text;

      // Pass to regular message handler
      const conversationService =
        context.getService<IReactorConversationsService>(
          "reactor.ReactorConversationService@1.0.0"
        );

      let personaId = args.personaId;
      if (!personaId && args.chatSessionId) {
        // `getChatSession` takes `{ id }`, not a bare id: a positional string
        // destructured to `id === undefined` and threw "Invalid conversation ID
        // format: undefined" (REACTORY-302016408/20261108/1108891525).
        const session = await conversationService.getChatSession({ id: args.chatSessionId });
        if (session) {
          personaId = (session as any).personaId || (session as any).botId || (session as any).persona?.id;
        }
      }

      return await conversationService.sendMessage({
        personaId,
        chatSessionId: args.chatSessionId,
        message: text,
      });
    } catch (error) {
      return {
        __typename: "ReactorErrorResponse",
        code: "AUDIO_PROCESSING_ERROR",
        message: error.message || "Error processing audio",
        timestamp: new Date(),
        recoverable: true,
        suggestion:
          "Try a clearer audio recording or type your message instead",
      };
    }
  }

  @mutation("ReactorAttachUserFileToSession")
  async ReactorAttachUserFileToSession(
    _: any,
    args: {
      params: {
        sessionId: string;
        fileId: string;
        path: string;
        description?: string;
        referenceOnly?: boolean;
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    try {
      const conversationService =
        context.getService<IReactorConversationsService>(
          "reactor.ReactorConversationService@1.0.0"
        );

      return await conversationService.attachUserFileToSession(
        args.params.sessionId,
        args.params.fileId,
        args.params.path,
        {
          description: args.params.description,
          referenceOnly: args.params.referenceOnly,
        }
      );
    } catch (error) {
      logger.error("Error attaching user file to session", error);
      return {
        __typename: "ReactorErrorResponse",
        code: "FILE_ATTACH_ERROR",
        message: error.message || "Error attaching file to session",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Please try again or contact support",
      };
    }
  }

  @mutation("ReactorPinFolderToSession")
  async ReactorPinFolderToSession(
    _: any,
    args: { params: { sessionId: string; path: string; name: string } },
    context: Reactory.Server.IReactoryContext
  ) {
    try {
      const conversationService =
        context.getService<IReactorConversationsService>(
          "reactor.ReactorConversationService@1.0.0"
        );
      return await conversationService.pinFolderToSession(
        args.params.sessionId,
        args.params.path,
        args.params.name
      );
    } catch (error) {
      logger.error("Error pinning folder", error);
      return {
        __typename: "ReactorErrorResponse",
        code: "FOLDER_PIN_ERROR",
        message: error.message || "Error pinning folder",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Please try again or contact support",
      };
    }
  }

  @mutation("ReactorPinGraphPerspectiveToSession")
  async ReactorPinGraphPerspectiveToSession(
    _: any,
    args: {
      params: {
        sessionId: string;
        label: string;
        kind?: string;
        rootId?: number;
        nodeId?: number;
        nodeName?: string;
        nodeType?: string;
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    try {
      const conversationService =
        context.getService<IReactorConversationsService>(
          "reactor.ReactorConversationService@1.0.0"
        );
      const { sessionId, ...perspective } = args.params;
      return await conversationService.pinGraphPerspectiveToSession(
        sessionId,
        perspective
      );
    } catch (error) {
      logger.error("Error pinning graph perspective", error);
      return {
        __typename: "ReactorErrorResponse",
        code: "PERSPECTIVE_PIN_ERROR",
        message: error.message || "Error pinning graph perspective",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Please try again or contact support",
      };
    }
  }

  @mutation("ReactorUnpinFolderFromSession")
  async ReactorUnpinFolderFromSession(
    _: any,
    args: { params: { sessionId: string; path: string; name: string } },
    context: Reactory.Server.IReactoryContext
  ) {
    try {
      const conversationService =
        context.getService<IReactorConversationsService>(
          "reactor.ReactorConversationService@1.0.0"
        );
      return await conversationService.unpinFolderFromSession(
        args.params.sessionId,
        args.params.path
      );
    } catch (error) {
      logger.error("Error unpinning folder", error);
      return {
        __typename: "ReactorErrorResponse",
        code: "FOLDER_UNPIN_ERROR",
        message: error.message || "Error unpinning folder",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Please try again or contact support",
      };
    }
  }

  @mutation("ReactorDetachUserFileFromSession")
  async ReactorDetachUserFileFromSession(
    _: any,
    args: { params: { 
      sessionId: string; 
      fileId: string; 
      delete?: boolean; // Optional, if true, delete the file after detaching
      path: string } },
    context: Reactory.Server.IReactoryContext
  ) {
    try {
      const conversationService =
        context.getService<IReactorConversationsService>(
          "reactor.ReactorConversationService@1.0.0"
        );
      
      return await conversationService.detachUserFileFromSession(
        args.params.sessionId,
        args.params.fileId,
        args.params.path
      );
    } catch (error) {
      logger.error("Error detaching user file from session", error);
      return {
        __typename: "ReactorErrorResponse",
        code: "FILE_DETACH_ERROR",
        message: error.message || "Error detaching file from session",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Please try again or contact support",
      };
    }
  }

  @mutation("ReactorStartVoiceSession")
  async ReactorStartVoiceSession(
    _: any,
    args: {
      input: {
        personaId: string;
        message?: string;
        ttsEnabled?: boolean;
        sttEnabled?: boolean;
        voice?: string;
        sttLanguage?: string;
        language?: string;
        providerId?: string;
        engine?: string;
        chatSessionId?: string;
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    try {
      const speechService = context.getService('speech.SpeechService@1.0.0') as any;
      const conversationService = context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );

      const { input } = args;
      let chatSessionId = input.chatSessionId;

      // If no existing session, create a new chat session
      if (!chatSessionId) {
        const session = await conversationService.startChatSession({
          personaId: input.personaId,
          message: input.message || '',
          systemPrompt: '',
          streamingMode: StreamingMode.NONE,
        });
        chatSessionId = session?.id || session?._id?.toString();
      }

      // Speech routing must not block the session: speech-to-text works without
      // a voice, and the catalogue, persona or speech module can be unavailable.
      // A failure reports `speechAvailable: false` instead of failing the start.
      let resolution: Awaited<ReturnType<ReactorVoiceService['resolve']>> | null = null;
      if (input.ttsEnabled !== false) {
        try {
          resolution = await context
            .getService<ReactorVoiceService>('reactor.ReactorVoiceService@1.0.0').resolve(input);
        } catch (error) {
          context.warn?.('Voice session speech resolution failed', { error: error?.message });
        }
      }

      return {
        __typename: "ReactorVoiceSession",
        chatSessionId,
        personaId: input.personaId,
        ttsEnabled: input.ttsEnabled !== false,
        sttEnabled: input.sttEnabled !== false,
        voice: resolution?.available ? resolution.voiceId : null,
        providerId: resolution?.available ? resolution.providerId : null,
        engine: resolution?.available ? resolution.engine : null,
        language: resolution?.requestedLanguage || input.language || null,
        speechAvailable: resolution?.available || false,
        sttLanguage: input.sttLanguage || null,
        ttsStreamUrl: speechService.getTTSStreamUrl(),
        sttStreamUrl: speechService.getSTTStreamUrl(),
        created: new Date(),
      };
    } catch (error) {
      return {
        __typename: "ReactorErrorResponse",
        code: "VOICE_SESSION_ERROR",
        message: error.message || "Error starting voice session",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Ensure the speech service is running and try again",
      };
    }
  }

  @mutation("ReactorEndVoiceSession")
  async ReactorEndVoiceSession(
    _: any,
    args: { chatSessionId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    // Voice session is a lightweight wrapper —  ending it is a no-op on the backend.
    // The underlying chat session is preserved for history.
    return true;
  }

  @mutation("ReactorSendVoiceMessage")
  async ReactorSendVoiceMessage(
    _: any,
    args: {
      audio: any;
      input: {
        chatSessionId: string;
        personaId: string;
        synthesizeResponse?: boolean;
        voice?: string;
        language?: string;
        providerId?: string;
        engine?: string;
        speed?: number;
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    try {
      const speechService = context.getService('speech.SpeechService@1.0.0') as any;
      const conversationService = context.getService<IReactorConversationsService>(
        "reactor.ReactorConversationService@1.0.0"
      );

      // Read the uploaded audio into a buffer
      const audioFile = await args.audio;
      const chunks: Buffer[] = [];
      const stream = audioFile.createReadStream();
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const audioBuffer = Buffer.concat(chunks);

      // Transcribe
      const transcription = await speechService.transcribe(audioBuffer);

      // Send through the conversation pipeline
      const chatResponse = await conversationService.sendMessage({
        personaId: args.input.personaId,
        chatSessionId: args.input.chatSessionId,
        message: transcription.text,
        language: args.input.language,
      });

      // Extract the assistant's response text
      const responseContent = chatResponse?.content || chatResponse?.message || '';

      // Optionally synthesize the response to audio
      let audioBase64: string | null = null;
      let audioFormat: string | null = null;
      let audioDuration: number | null = null;

      let speechError: string | null = null;
      let voiceMetadata: any = {};
      if (args.input.synthesizeResponse && responseContent) {
        try {
          const voiceService = context.getService<ReactorVoiceService>('reactor.ReactorVoiceService@1.0.0');
          const { audio, resolution } = await voiceService.synthesize(responseContent, {
            ...args.input, language: chatResponse?.responseLanguage || args.input.language,
          });
          voiceMetadata = resolution.available ? {
            voice: resolution.voiceId, providerId: resolution.providerId,
            engine: resolution.engine, language: resolution.requestedLanguage,
          } : { language: resolution.requestedLanguage };
          if (audio) {
            audioBase64 = audio.audioBuffer.toString('base64');
            audioFormat = audio.format;
            audioDuration = audio.duration;
          } else {
            speechError = 'No compatible speech voice is available';
          }
        } catch (error) {
          // Speech failure must not discard an already generated text response.
          speechError = 'Speech synthesis is unavailable';
          context.warn?.('Voice response synthesis failed', { error: error.message });
        }
      }

      return {
        __typename: "ReactorVoiceChatMessage",
        sessionId: args.input.chatSessionId,
        content: responseContent,
        role: "assistant",
        audioBase64,
        audioFormat,
        audioDuration,
        speechError,
        ...voiceMetadata,
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        __typename: "ReactorErrorResponse",
        code: "VOICE_MESSAGE_ERROR",
        message: error.message || "Error processing voice message",
        timestamp: new Date(),
        recoverable: true,
        suggestion: "Try a clearer audio recording or type your message instead",
      };
    }
  }

  @mutation("ReactorSessionLog")
  async ReactorSessionLog(
    _: any,
    args: {
      input: {
        chatSessionId: string;
        entries: Array<{
          level: "debug" | "info" | "warn" | "error";
          message: string;
          meta?: Record<string, unknown>;
          timestamp: Date;
          source?: string;
        }>;
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const { chatSessionId, entries } = args.input;

    if (!chatSessionId || !entries || !Array.isArray(entries)) {
      return { accepted: 0, dropped: 0 };
    }

    const sessionLogger = ChatSessionResourceManager.forSession(chatSessionId);
    if (!sessionLogger) {
      return { accepted: 0, dropped: entries.length };
    }

    const VALID_LEVELS = new Set(["debug", "info", "warn", "error"]);
    const MAX_ENTRIES = 100;
    const MAX_MESSAGE_LENGTH = 2000;
    const MAX_META_LENGTH = 4000;

    const batch = entries.slice(0, MAX_ENTRIES);
    let accepted = 0;

    for (const entry of batch) {
      const level = VALID_LEVELS.has(entry.level) ? entry.level : "info";
      const source = (entry.source || "client").slice(0, 100);
      const prefix = `[CLIENT:${source}]`;
      const message = `${prefix} ${(entry.message || "").slice(0, MAX_MESSAGE_LENGTH)}`;

      let meta: Record<string, unknown> = {
        clientTimestamp: entry.timestamp,
        userId: context.user?.id,
      };

      if (entry.meta) {
        try {
          const serialized = JSON.stringify(entry.meta);
          if (serialized.length <= MAX_META_LENGTH) {
            meta = { ...meta, ...entry.meta };
          }
        } catch {
          // Skip meta that can't be serialized
        }
      }

      sessionLogger[level](message, meta);
      accepted++;
    }

    return { accepted, dropped: entries.length - accepted };
  }
}

export default ReactorChatResolver;
