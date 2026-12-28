import { DIRECTOR_INVITE_TTL, sanitizeDirectorCommand, sanitizeDirectorState } from "../shared/directorControl.js";

// The original Director owns media and the one Program compositor. A delegated
// controller can operate that production, but can never claim the Director lease.
export class DirectorControllers {
  constructor(room) {
    this.room = room;
    this.unlocked = false;
    this.invite = null;
    this.controllerId = null;
    this.snapshot = null;
    this.recentCommands = new Set();
  }

  validInvite(token) {
    return Boolean(token && this.unlocked && this.room.getActiveDirector() &&
      this.invite?.token === token && this.invite.expiresAt > Date.now());
  }

  status() {
    const director = this.room.getActiveDirector();
    if (director) this.room.send(director, "director:sharing", {
      unlocked: this.unlocked, controllerId: this.controllerId, invite: this.invite
    });
  }

  lock(reason = "The first Director locked the controls.") {
    const controller = this.room.sessions.get(this.controllerId);
    this.unlocked = false;
    this.invite = null;
    this.controllerId = null;
    this.snapshot = null;
    this.recentCommands.clear();
    if (controller) {
      controller.role = "revoked-controller";
      this.room.send(controller, "controller:denied", { message: reason });
      try { controller.ws.close?.(1000, "Director controls locked"); } catch {}
    }
    this.status();
  }

  remove(session) {
    if (session.id === this.room.activeDirectorId) {
      this.lock("The first Director disconnected. Ask them to unlock and share a new invite.");
    } else if (session.id === this.controllerId) {
      this.controllerId = null;
      this.room.send(this.room.getActiveDirector(), "controller:left", { socketId: session.id });
      this.status();
    }
  }

  handle(session, event, payload) {
    if (!event?.startsWith("controller:") && !event?.startsWith("director:sharing")) return false;
    const primary = this.room.getActiveDirector();
    const isPrimary = primary?.id === session.id;

    if (event === "director:sharing" && isPrimary) {
      if (payload.unlocked === false) this.lock();
      else if (payload.unlocked === true) {
        this.unlocked = true;
        if (!this.invite || payload.renew || this.invite.expiresAt <= Date.now()) {
          this.invite = { token: crypto.randomUUID() + crypto.randomUUID(), expiresAt: Date.now() + DIRECTOR_INVITE_TTL };
        }
        this.status();
      } else this.status();
      return true;
    }

    if (event === "controller:join") {
      if (session.role === "controller" && this.controllerId === session.id && this.unlocked && primary) {
        this.room.send(session, "controller:granted", { directorId: primary.id });
        if (this.snapshot) this.room.send(session, "controller:state", this.snapshot);
        this.room.send(primary, "controller:joined", { socketId: session.id });
        return true;
      }
      if (!session.controllerOnly || !this.validInvite(session.controllerToken)) {
        this.room.send(session, "controller:denied", { message: "This Director invite has expired or the controls are locked. Ask for a new QR code." });
        return true;
      }
      const existing = this.room.sessions.get(this.controllerId);
      if (existing && existing.id !== session.id) {
        const stale = existing.ws?.readyState >= 2 || Date.now() - existing.lastSeenAt > 45000;
        if (stale) this.room.removeSession(existing);
        else {
          this.room.send(session, "controller:denied", { message: "A second Director is already connected. This session supports two Directors." });
          return true;
        }
      }
      session.role = "controller";
      this.controllerId = session.id;
      this.room.send(session, "controller:granted", { directorId: primary.id });
      if (this.snapshot) this.room.send(session, "controller:state", this.snapshot);
      this.room.send(primary, "controller:joined", { socketId: session.id });
      this.status();
      return true;
    }

    const controller = this.room.sessions.get(this.controllerId);
    if (!this.unlocked || !primary || !controller) return true;
    const isController = session.id === controller.id && session.role === "controller";
    if (event === "controller:state" && isPrimary) {
      this.snapshot = sanitizeDirectorState(payload);
      this.room.send(controller, event, this.snapshot);
    } else if (event === "controller:command" && isController) {
      const command = sanitizeDirectorCommand(payload);
      const id = typeof payload.id === "string" ? payload.id.slice(0, 80) : "";
      if (!command || !id || this.recentCommands.has(id)) return true;
      if (Number(payload.revision) !== this.snapshot?.revision) {
        this.room.send(controller, "controller:command-result", { id, error: "Controls changed. Review the current shot and try again." });
        if (this.snapshot) this.room.send(controller, "controller:state", this.snapshot);
        return true;
      }
      this.recentCommands.add(id);
      if (this.recentCommands.size > 256) this.recentCommands.delete(this.recentCommands.values().next().value);
      this.room.send(primary, event, { ...command, id, revision: this.snapshot.revision });
    } else if (event === "controller:command-result" && isPrimary) {
      this.room.send(controller, event, { id: String(payload.id || "").slice(0, 80), error: String(payload.error || "").slice(0, 200) });
    } else if (event === "controller:ready" && isController) {
      this.room.send(primary, "controller:joined", { socketId: controller.id });
    } else if (["controller:offer", "controller:answer", "controller:ice"].includes(event)) {
      if ((event === "controller:offer" && !isPrimary) || (event === "controller:answer" && !isController)) return true;
      if (!isPrimary && !isController) return true;
      if (JSON.stringify(payload).length > 60000) return true;
      const target = isPrimary ? controller : primary;
      this.room.send(target, event, { ...payload, from: session.id });
    }
    return true;
  }
}
