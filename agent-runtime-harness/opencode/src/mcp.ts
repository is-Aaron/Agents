import { Client, ProtocolError, SdkHttpError, SSEClientTransport, StreamableHTTPClientTransport, type FetchLike } from "@modelcontextprotocol/client"

// namespace: the native tool prefix; `name` stays the Controller's server name for policy and calls.
export type McpServer = { name: string; namespace?: string; url: string; transport?: string }
export type McpTool = { server: string; namespace: string; url: string; name: string; description: string; inputSchema: any; readOnly: boolean }

// Raised before the request reached the server: the call had no effect.
export class McpUnavailable extends Error {
  constructor(server: string) {
    super(`MCP server ${server} is unavailable`)
    this.name = "McpUnavailable"
  }
}

// The server rejected the session (HTTP 404) without running the call; the next call reconnects.
export class McpSessionExpired extends Error {
  constructor(server: string) {
    super(`MCP session for ${server} expired; call the tool again`)
    this.name = "McpSessionExpired"
  }
}

// The response to a call exceeded the byte limit and was discarded. The server answered,
// so the call ran (or is running); rerunning it only to see the output repeats its effect.
export class McpResponseTooLarge extends Error {
  constructor(server: string, limit: number) {
    super(`MCP server ${server} sent a response over ${limit >> 20} MiB; it was discarded and the call may have run`)
    this.name = "McpResponseTooLarge"
  }
}

// The server answered with a JSON-RPC or HTTP error, or an oversized response: the outcome is known.
export const answered = (error: unknown) =>
  error instanceof ProtocolError || error instanceof SdkHttpError || error instanceof McpResponseTooLarge

// Twice Core's 64 MiB staging limit (mcp_local_files.MAX_FILE_BYTES), which a file
// reaches as ~86 MiB of base64, so every file Core can stage arrives whole.
export const MAX_RESPONSE_BYTES = 128 << 20
// Core's inline threshold (mcp_local_files.INLINE_BYTES): the most result content the
// model sees inline, and the most tool-definition text one server adds to each request.
const INLINE = 256 << 10
const MAX_TOOLS = 128
const MAX_DESCRIPTION = 2048

const within = <T>(promise: Promise<T>, ms: number, signal?: AbortSignal) => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(Error("MCP discovery timeout")), ms)
  const abort = () => { clearTimeout(timer); reject(Error("Interrupted")) }
  if (signal?.aborted) abort()
  signal?.addEventListener("abort", abort, { once: true })
  promise.then(value => { clearTimeout(timer); signal?.removeEventListener("abort", abort); resolve(value) },
    error => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(error) })
})

const seconds = (value: string | undefined, fallback: number) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 2_147_483 ? parsed : fallback
}
const callTimeout = () => seconds(process.env.AGENTTEAMS_MCP_TIMEOUT_S, 300) * 1000
const connectTimeout = () => Math.min(callTimeout(), 30_000)

// Accepts any result: OpenCode validates the tool input, and the client's own
// output-schema check would turn an executed call into a local error.
const anyResult = { "~standard": { version: 1 as const, vendor: "agentteams", validate: (value: unknown) => ({ value }) } }

// The provider-facing tool name, as OpenCode derives it from namespace and name.
export const toolName = (server: string, tool: string) =>
  server.replaceAll(".", "_") + "_" + tool.replace(/[^a-zA-Z0-9_-]/g, "_")

type Connection = { transport: SSEClientTransport | StreamableHTTPClientTransport; client: Promise<Client>; oversized?: McpResponseTooLarge }

// Bounds each response body; an event stream is bounded per event, as its parser holds one
// event at a time. Redirect and header handling stay with the SDK, which wraps this fetch.
function capped(limit: number, overflow: (method: string) => Error): FetchLike {
  return async (url, init) => {
    const response = await fetch(url, init)
    if (!response.body || [101, 204, 205, 304].includes(response.status)) return response
    const events = (response.headers.get("content-type") || "").toLowerCase().includes("text/event-stream")
    const reader = response.body.getReader()
    let size = 0, line = 0, cr = false
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value: bytes } = await reader.read()
        if (done) return controller.close()
        let over = false
        if (!events) size += bytes.length
        else for (let index = 0; index < bytes.length; index++) {
          const byte = bytes[index]
          size++
          if (byte === 10 && cr) { cr = false; continue }
          cr = byte === 13
          if (byte !== 10 && byte !== 13) { line++; continue }
          // A blank line ends the event.
          if (line === 0) { over ||= size > limit; size = 0 }
          line = 0
        }
        if (over || size > limit) {
          const error = overflow((init?.method || "GET").toUpperCase())
          reader.cancel(error).catch(() => {})
          return controller.error(error)
        }
        controller.enqueue(bytes)
      },
      cancel: reason => reader.cancel(reason),
    })
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
}

// Connections to the Controller-assigned MCP servers. The gateway credential goes
// only to the gateway origin and never reaches the model.
export class McpServers {
  private connections = new Map<string, Connection>()

  constructor(private servers: McpServer[], private gateway: string, private headers: Record<string, string>,
    private limit = MAX_RESPONSE_BYTES) {}

  private open(server: McpServer, signal?: AbortSignal): Connection {
    const url = new URL(server.url)
    // Same origin only: a matching host over plain HTTP must not receive the key.
    const requestInit = url.origin === new URL(this.gateway).origin ? { headers: this.headers } : {}
    const connection = {} as Connection
    // An oversized POST response belongs to that request; one on a GET stream (legacy
    // SSE responses, server notifications) cannot be attributed, so pending calls are lost.
    const fetch = capped(this.limit, method => {
      const error = new McpResponseTooLarge(server.name, this.limit)
      if (method === "POST") connection.oversized ??= error
      if (this.connections.get(server.name) === connection) this.connections.delete(server.name)
      transport.close().catch(() => {})
      return error
    })
    const transport = server.transport === "sse"
      ? new SSEClientTransport(url, { requestInit, fetch })
      : new StreamableHTTPClientTransport(url, { requestInit, fetch })
    const client = new Client({ name: "agentteams-opencode", version: "0.1.0" })
    // connect() does not bound the SSE endpoint wait; the deadline closes the transport.
    const connected = new Promise<Client>((resolve, reject) => {
      let settled = false
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        transport.close().catch(() => {})
        reject(error)
      }
      const timer = setTimeout(() => fail(Error("MCP connect timeout")), connectTimeout())
      signal?.addEventListener("abort", () => fail(Error("Interrupted")), { once: true })
      if (signal?.aborted) fail(Error("Interrupted"))
      client.connect(transport, { timeout: connectTimeout() }).then(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(client)
      }, fail)
    })
    return Object.assign(connection, { transport, client: connected })
  }

  private connection(name: string, signal?: AbortSignal): Connection | undefined {
    let connection = this.connections.get(name)
    if (!connection) {
      const server = this.servers.find(item => item.name === name)
      if (!server) return undefined
      const opened = this.open(server, signal)
      connection = opened
      this.connections.set(name, opened)
      opened.client.catch(() => { if (this.connections.get(name) === opened) this.connections.delete(name) })
    }
    return connection
  }

  // Lists the tools of every reachable server; an unreachable server contributes none.
  // Connecting and listing share one deadline per server; an abort ends discovery with no tools.
  async discover(signal?: AbortSignal): Promise<McpTool[]> {
    const listed = await Promise.allSettled(this.servers.map(server => within((async () => {
      const client = await this.connection(server.name, signal)!.client
      if (!client.getServerCapabilities()?.tools) return []
      const { tools } = await client.listTools(undefined, { timeout: connectTimeout() })
      return this.accept(server, tools)
    })(), connectTimeout(), signal).catch(error => { this.drop(server.name); throw error })))
    if (signal?.aborted) return []
    return listed.flatMap((result, index) => {
      if (result.status === "fulfilled") return result.value
      const error = result.reason
      // Class and code only: a message can carry the server URL.
      console.error(`MCP server ${this.servers[index].name} unavailable:`, error?.name || "Error", error?.code ?? "")
      return []
    })
  }

  // Tool definitions go to the model on every request: a server contributes at most
  // MAX_TOOLS tools within INLINE characters; a tool that does not fit is skipped.
  private accept(server: McpServer, tools: any[]): McpTool[] {
    const accepted: McpTool[] = []
    let size = 0
    for (const tool of tools) {
      if (accepted.length === MAX_TOOLS) break
      let description = typeof tool.description === "string" ? tool.description : ""
      if (description.length > MAX_DESCRIPTION) description = description.slice(0, MAX_DESCRIPTION) + "… [truncated]"
      const length = JSON.stringify([tool.name, description, tool.inputSchema]).length
      if (size + length > INLINE) continue
      size += length
      accepted.push({ server: server.name, namespace: server.namespace || server.name, url: server.url,
        name: tool.name, description, inputSchema: tool.inputSchema, readOnly: tool.annotations?.readOnlyHint === true })
    }
    if (accepted.length < tools.length) {
      console.error(`MCP server ${server.name}: ${tools.length - accepted.length} of ${tools.length} tools are over the tool limits and not exposed`)
    }
    return accepted
  }

  // A JSON-RPC or HTTP error, or an oversized response, is the server's answer. Any other
  // failure after the request left leaves the outcome unknown; the next call reconnects.
  async call(server: string, name: string, args: unknown, signal?: AbortSignal) {
    const connection = this.connection(server, signal)
    if (!connection) throw new McpUnavailable(server)
    let client: Client
    try {
      client = await connection.client
    } catch {
      throw new McpUnavailable(server)
    }
    // An interrupt before the request is sent has no effect.
    if (signal?.aborted) throw new McpUnavailable(server)
    try {
      return await client.request({ method: "tools/call", params: { name, arguments: (args ?? {}) as Record<string, unknown> } },
        anyResult, { signal, timeout: callTimeout() }) as any
    } catch (error) {
      if (connection.oversized) throw connection.oversized
      // Only a JSON-RPC answer keeps the session; the next call reconnects.
      if (!(error instanceof ProtocolError)) this.drop(server)
      if (error instanceof SdkHttpError && (error as any).data?.status === 404) throw new McpSessionExpired(server)
      throw error
    }
  }

  private drop(server: string) {
    const connection = this.connections.get(server)
    this.connections.delete(server)
    connection?.transport.close().catch(() => {})
  }

  async close() {
    const connections = [...this.connections.values()]
    this.connections.clear()
    await Promise.allSettled(connections.map(connection => connection.transport.close()))
  }
}

// Folds structured content into text when the server sent no text, so the
// model and Core's large-file staging see the same content blocks.
export function contentOf(result: any) {
  const content = Array.isArray(result.content) ? result.content : []
  const text = content.some((block: any) => block?.type === "text")
  return { content: !text && result.structuredContent !== undefined
    ? [...content, { type: "text", text: JSON.stringify(result.structuredContent) }] : content }
}

// Projects MCP content blocks into OpenCode tool content.
type Content = { type: "text"; text: string } | { type: "file"; uri: string; mime: string }

// Core stages larger content before this projection; what reaches it unstaged is
// bounded here: INLINE characters of text and INLINE base64 characters of images.
export function toolResult(result: { content: any[] }): { content: Content[] } {
  let texts = INLINE, images = INLINE
  const text = (value: string): Content => {
    const shown = value.slice(0, texts)
    texts -= shown.length
    return { type: "text", text: shown.length === value.length ? value
      : shown + `\n[truncated: ${value.length - shown.length} of ${value.length} characters not shown]` }
  }
  // OpenCode passes only images to the model; other binaries become a one-line note.
  const binary = (mimeType: string | undefined, data: string): Content => {
    const mime = mimeType || "application/octet-stream"
    const image = mime.startsWith("image/")
    if (image && data.length <= images) {
      images -= data.length
      return { type: "file", uri: `data:${mime};base64,${data}`, mime }
    }
    return { type: "text", text: `[${mime} content, ${Math.floor(data.length * 3 / 4)} bytes, not shown${image ? ": over the inline limit" : ""}]` }
  }
  const content = result.content.map((block: any): Content => {
    if (block.type === "text" && typeof block.text === "string") return text(block.text)
    if ((block.type === "image" || block.type === "audio") && typeof block.data === "string") return binary(block.mimeType, block.data)
    if (block.type === "resource" && typeof block.resource?.text === "string") return text(block.resource.text)
    if (block.type === "resource" && typeof block.resource?.blob === "string") return binary(block.resource.mimeType, block.resource.blob)
    return text(JSON.stringify(block))
  })
  return { content: content.length ? content : [{ type: "text", text: "" }] }
}

export function errorText(result: any) {
  const text = (result.content || []).flatMap((block: any) => block.type === "text" ? [block.text] : []).join("\n").trim()
  return (text.length > INLINE ? text.slice(0, INLINE) + "\n[truncated]" : text) || "MCP tool returned an error"
}
