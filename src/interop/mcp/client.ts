/**
 * UAS — MCP client (IP-003).
 *
 * Consumes tools from any MCP server. The client performs the `initialize`
 * handshake, lists the server's tools, and calls them by name. Tool results are
 * surfaced as `ToolResult`-shaped values so they can be fed straight back into
 * the UAS agent loop as `toolResult` content blocks.
 *
 * The transport is injectable (in-memory for tests, stdio for real servers).
 */
import type { ToolResult } from '../../runtime/tool-executor.js';
import {
  JSON_RPC,
  type McpContent,
  type McpInitializeResult,
  type McpTool,
  type McpToolResult,
  type McpTransport,
} from './protocol.js';
import { JsonRpcClient } from './server.js';

/** As long as a shell command may run: a server that never answers must not hold a task forever. */
const CALL_TIMEOUT_MS = 10 * 60_000;
/** Stops a server whose list never ends. */
const MAX_PAGES = 100;

/** One part of a result as text. A picture or sound is named, so the model knows that it is there. */
function asText(part: McpContent): string {
  const text = part.text ?? part.resource?.text;
  if (text !== undefined) return text;
  const about = [part.mimeType ?? part.resource?.mimeType, part.uri ?? part.resource?.uri].filter(Boolean).join(', ');
  return `[${part.type}${about === '' ? '' : `: ${about}`}]`;
}

export interface McpClientOptions {
  /** Client name reported in `initialize`. */
  readonly name?: string;
  /** Client version reported in `initialize`. */
  readonly version?: string;
}

/**
 * The UAS MCP client.
 */
export class McpClient {
  private readonly rpc: JsonRpcClient;
  private readonly name: string;
  private readonly version: string;
  private initialized = false;
  private info: McpInitializeResult | undefined;

  constructor(transport: McpTransport, options: McpClientOptions = {}) {
    this.rpc = new JsonRpcClient(transport);
    this.name = options.name ?? 'uas-client';
    this.version = options.version ?? '0.1.0';
  }

  /** Perform the `initialize` handshake. Must be called before other methods. */
  async initialize(): Promise<McpInitializeResult> {
    const result = await this.rpc.request<McpInitializeResult>('initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: this.name, version: this.version },
      capabilities: {},
    });
    this.info = result;
    this.initialized = true;
    this.rpc.notify('notifications/initialized');
    return result;
  }

  /** The server's tools. Initializes on demand. */
  async listTools(): Promise<McpTool[]> {
    if (!this.initialized) await this.initialize();
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = cursor !== undefined ? { cursor } : {};
      const result = await this.rpc.request<{ tools: McpTool[]; nextCursor?: string }>('tools/list', params);
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (cursor === undefined || cursor === '') break;
    }
    return tools;
  }

  /**
   * Call a tool on the server. Returns a `ToolResult`-shaped value so the
   * result can be fed back into the agent loop.
   */
  async callTool(name: string, input: Record<string, unknown> = {}, signal?: AbortSignal): Promise<ToolResult> {
    let result: McpToolResult;
    const limit = AbortSignal.timeout(CALL_TIMEOUT_MS);
    try {
      if (!this.initialized) await this.initialize();
      result = await this.rpc.request<McpToolResult>(
        'tools/call',
        { name, arguments: input },
        signal !== undefined ? AbortSignal.any([signal, limit]) : limit
      );
    } catch (err) {
      return { ok: false, output: '', error: `MCP tool call failed: ${String(err)}` };
    }
    const parts = (result.content ?? []).map(asText);
    if (parts.length === 0 && result.structuredContent !== undefined)
      parts.push(JSON.stringify(result.structuredContent));
    const text = parts.join('\n');
    if (result.isError === true) {
      return { ok: false, output: '', error: text || 'tool error' };
    }
    return { ok: true, output: text };
  }

  /** The server info from the handshake (undefined before `initialize`). */
  get serverInfo(): McpInitializeResult | undefined {
    return this.info;
  }

  close(): void {
    this.rpc.close();
  }
}

/** Create an MCP client over a transport. */
export function createMcpClient(transport: McpTransport, options?: McpClientOptions): McpClient {
  return new McpClient(transport, options);
}

// Re-export the JSON-RPC error codes for consumers building custom transports.
export { JSON_RPC };
