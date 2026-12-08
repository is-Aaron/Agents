import { createHash } from "node:crypto"
import { createServer, type Server, type Socket } from "node:net"
import { unlink } from "node:fs/promises"
import type { Rpc } from "./protocol"

export type SteerState = "queued" | "delivered" | "rejected"
// seen: persisted and passed to the model, but its native commit failed.
type Steer = { state: SteerState; id: string; text: string; seen?: boolean; source?: { key: string; snapshot: any } }

const MAX_REQUEST = 1 << 20

export const steerMessageID = (sessionID: string, eventID: string) =>
  "msg_" + createHash("sha256").update("agentteams-steer:" + sessionID + ":" + eventID).digest("hex")

// Applies controls claimed by the parent bridge to the bound session, one at a time.
// Listening starts before the turn: a stop claimed before it begins ends it without a model request.
export class TurnControls {
  readonly steers = new Map<string, Steer>()
  stopped = false
  active = false
  // Aborted by a stop before the turn begins, or by shutdown: startup work ends and the turn does not begin.
  readonly halt = new AbortController()
  private started = false
  private tail: Promise<unknown> = Promise.resolve()
  private server?: Server
  private readonly sockets = new Set<Socket>()

  constructor(private host: () => any, private sessionID: () => string,
    private rpc: Rpc, private phaseComplete: () => boolean) {}

  handle(request: any): Promise<any> {
    return this.serial(() => request?.action === "stop" ? this.stop() : this.steer(request))
  }

  // Starts the turn unless halted first; serialized with controls, so a later stop interrupts it.
  begin(start: () => Promise<unknown>): Promise<boolean> {
    return this.serial(async () => {
      if (this.halt.signal.aborted) return false
      this.started = true
      await start()
      this.active = true
      return true
    })
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run)
    this.tail = result.catch(() => {})
    return result
  }

  private async steer(request: any) {
    const eventID = request?.event_id
    if (request?.action !== "steer" || typeof eventID !== "string" || !eventID.startsWith("$")
        || typeof request.body !== "string" || !request.body.trim()) throw Error("InvalidSteer")
    const existing = this.steers.get(eventID)
    if (existing) return { state: existing.state }
    // No state: the parent retries, as when the driver is not yet listening.
    if (!this.started && !this.stopped) return { state: null }
    if (!this.active || this.stopped || this.phaseComplete()) return { state: "rejected" }
    if (request.source_key && !request.snapshot) throw Error("MissingSnapshot")
    const sender = typeof request.sender === "string" && request.sender.startsWith("@") ? { sender: request.sender } : {}
    // JSON, like the first input: text in the body cannot pose as another sender.
    const steer: Steer = { state: "queued", id: steerMessageID(this.sessionID(), eventID),
      text: "Matrix message:\n" + JSON.stringify({ event_id: eventID, ...sender, body: request.body }),
      source: request.source_key ? { key: request.source_key, snapshot: request.snapshot } : undefined }
    this.steers.set(eventID, steer)
    try {
      // resume=false: an idle session must not start another native run.
      await this.host().sessions.prompt({ sessionID: this.sessionID(), id: steer.id, text: steer.text,
        delivery: "steer", resume: false, metadata: { "agentteams.event_id": eventID } })
    } catch (error) {
      this.steers.delete(eventID)
      throw error
    }
    return { state: "queued" }
  }

  private async stop() {
    if (!this.started) {
      this.stopped = true
      this.halt.abort()
      return { state: "stopping" }
    }
    // A completed phase keeps its result; the stop no longer applies.
    if (!this.active || this.phaseComplete()) return { state: "ended" }
    if (!this.stopped) {
      this.stopped = true
      try {
        await this.host().sessions.interrupt({ sessionID: this.sessionID(), resume: false })
      } catch (error) {
        this.stopped = false
        throw error
      }
      await this.cancelQueued()
    }
    return { state: "stopping" }
  }

  // Before each model step: confirm steers persisted as User rows. A failed receipt retries next step.
  async deliver() {
    for (const steer of this.steers.values()) {
      if (steer.state === "queued") await this.confirm(steer, true).catch(() => false)
    }
  }

  private async confirm(steer: Steer, beforeModel: boolean) {
    const row = await this.host().session.message.get({ sessionID: this.sessionID(), messageID: steer.id })
    if (row?.type !== "user" || row.text !== steer.text) return false
    if (beforeModel) steer.seen = true
    if (steer.source) {
      const digest = createHash("sha256").update(JSON.stringify(row)).digest("hex")
      await this.rpc("recovery", { action: "matrix.native.commit", event_key: steer.source.key,
        snapshot: steer.source.snapshot, native_ref: this.sessionID() + ":" + steer.id, native_digest: digest })
    }
    steer.state = "delivered"
    return true
  }

  // Cancel steers the model has not seen; the parent rejects them (supplements later run as follow-ups).
  async cancelQueued() {
    for (const steer of this.steers.values()) {
      if (steer.state !== "queued") continue
      if (steer.seen && await this.confirm(steer, false).catch(() => false)) continue
      try {
        await this.host().sessions.inbox.cancel({ sessionID: this.sessionID(), inboxID: steer.id })
      } catch {}
      steer.state = "rejected"
    }
  }

  discard() {
    return this.serial(async () => {
      this.active = false
      await this.cancelQueued()
    })
  }

  states() {
    return Object.fromEntries([...this.steers].map(([event, steer]) => [event, steer.state]))
  }

  async listen(path: string) {
    this.server = createServer(connection => {
      this.sockets.add(connection)
      connection.on("close", () => this.sockets.delete(connection))
      connection.on("error", () => {})
      connection.setEncoding("utf8")
      let buffer = ""
      connection.on("data", chunk => {
        buffer += chunk
        if (Buffer.byteLength(buffer) > MAX_REQUEST) {
          connection.end(JSON.stringify({ error: "RequestTooLarge" }) + "\n")
          buffer = ""
          return
        }
        let index: number
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          let request: any
          try {
            request = JSON.parse(line)
          } catch {
            connection.end(JSON.stringify({ error: "InvalidRequest" }) + "\n")
            return
          }
          this.handle(request).then(
            value => connection.write(JSON.stringify(value) + "\n"),
            error => connection.write(JSON.stringify({ error: !(error instanceof Error) ? "Error"
              : error.name === "Error" ? error.message : error.name }) + "\n"))
        }
      })
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject)
      this.server!.listen(path, () => resolve())
    })
  }

  async close(path?: string) {
    for (const socket of this.sockets) socket.destroy()
    if (this.server) await new Promise<void>(resolve => this.server!.close(() => resolve()))
    if (path) await unlink(path).catch(() => {})
  }
}
