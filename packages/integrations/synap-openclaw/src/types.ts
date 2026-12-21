/**
 * The slice of the OpenClaw plugin API this plugin uses, typed locally so the
 * package has no runtime or type dependency on `openclaw`. Field names and
 * shapes are copied from openclaw@2026.12.11 (see SPIKE.md for the source
 * lines); everything is optional because the host omits fields it cannot fill.
 */

/** Host-minted memory partition for one turn. Never rebuilt by the plugin. */
export type MemoryAudience =
  | { kind: 'owner-private'; agentId: string }
  | { kind: 'conversation'; agentId: string; sessionKey: string; sessionId: string };

/** `PluginHookAgentContext`, second argument of `before_prompt_build` and `agent_end`. */
export interface HookAgentContext {
  runId?: string;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  memoryAudience?: MemoryAudience;
  messageProvider?: string;
  /** Channel id for channel-originated runs, e.g. `telegram`. */
  channel?: string;
  accountId?: string;
  /** Conversation target id (Telegram chat id, Discord channel id). */
  chatId?: string;
  channelId?: string;
  /** Channel-scoped sender id. Present only on user-triggered runs with a known sender. */
  senderId?: string;
  trigger?: string;
}

export interface BeforePromptBuildEvent {
  prompt: string;
  currentUserMessage?: string;
  messages: unknown[];
}

export interface BeforePromptBuildResult {
  prependContext?: string;
  appendSystemContext?: string;
}

export interface AgentEndEvent {
  runId?: string;
  messages: unknown[];
  success: boolean;
  error?: string;
}

/** `OpenClawPluginToolContext`, passed to tool factories. */
export interface ToolContext {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  messageChannel?: string;
  agentAccountId?: string;
  nativeChannelId?: string;
  requesterSenderId?: string;
  senderIsOwner?: boolean;
  memoryAudience?: MemoryAudience;
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  details?: Record<string, unknown>;
}

export interface AgentTool {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (toolCallId: string, params: Record<string, unknown>) => Promise<ToolResult>;
}

export type ToolFactory = (ctx: ToolContext) => AgentTool | null | undefined;

export interface PluginLogger {
  debug?: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

export interface ServiceContext {
  logger?: PluginLogger;
}

export interface PluginService {
  id: string;
  start: (ctx: ServiceContext) => void | Promise<void>;
  stop?: (ctx: ServiceContext) => void | Promise<void>;
}

export interface MemoryPromptSectionParams {
  availableTools: Set<string>;
}

export interface MemoryPluginCapability {
  promptBuilder?: (params: MemoryPromptSectionParams) => string[];
  recallToolNames?: readonly string[];
}

/** The OpenClaw config fields this plugin reads. */
export interface HostConfig {
  session?: {
    dmScope?: string;
    identityLinks?: Record<string, unknown>;
  };
  plugins?: {
    entries?: Record<string, { hooks?: { allowConversationAccess?: boolean } } | undefined>;
  };
}

export interface OpenClawPluginApiLike {
  id: string;
  config?: HostConfig;
  pluginConfig?: Record<string, unknown>;
  logger: PluginLogger;
  on: (hookName: string, handler: (event: any, ctx: any) => unknown, opts?: Record<string, unknown>) => void;
  registerTool: (tool: ToolFactory, opts?: { name?: string; names?: string[] }) => void;
  registerMemoryCapability: (capability: MemoryPluginCapability) => void;
  registerService: (service: PluginService) => void;
}
