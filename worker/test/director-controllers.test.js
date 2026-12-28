import test from "node:test";
import assert from "node:assert/strict";
import worker, { ScenePilotRoom } from "../index.js";

function setup() {
  const room = new ScenePilotRoom({}, {});
  function session(id, extra = {}) {
    const sent = [];
    const value = { id, role: null, canDirect: false, lastSeenAt: Date.now(), ...extra,
      ws: { readyState: 1, send: raw => sent.push(JSON.parse(raw)), close() { this.readyState = 3; } }, sent };
    room.sessions.set(id, value);
    return value;
  }
  const primary = session("primary", { canDirect: true, userId: "owner" });
  const emit = (from, event, payload = {}) => room.handleMessage(from, JSON.stringify({ event, payload }));
  emit(primary, "director:join");
  const unlock = () => { emit(primary, "director:sharing", { unlocked: true }); return room.directorControllers.invite.token; };
  const join = (id = "second", token = room.directorControllers.invite?.token) => {
    const second = session(id, { controllerOnly: true, controllerToken: token });
    emit(second, "controller:join");
    return second;
  };
  return { room, session, primary, emit, unlock, join };
}

test("controls start locked, only the primary can unlock, and invalid invites cannot join", () => {
  const { room, session, primary, emit, join } = setup();
  const stranger = session("stranger", { canDirect: true });
  emit(stranger, "director:sharing", { unlocked: true });
  assert.equal(room.directorControllers.unlocked, false);
  const second = join("second", "invalid");
  assert.notEqual(second.role, "controller");
  assert.equal(second.sent.at(-1).event, "controller:denied");
  assert.equal(room.activeDirectorId, primary.id);
});

test("an invited second Director joins without resetting Program or camera slots; a third is refused", () => {
  const { room, primary, emit, unlock, join } = setup();
  room.liveSlots = [2, 5];
  const token = unlock();
  const second = join();
  assert.equal(second.role, "controller");
  assert.deepEqual(room.liveSlots, [2, 5]);
  assert.equal(room.activeDirectorId, primary.id);
  const third = join("third", token);
  assert.notEqual(third.role, "controller");
  assert.equal(third.sent.at(-1).event, "controller:denied");
  second.canDirect = true;
  emit(second, "director:join");
  emit(second, "camera:join", { slotId: 8 });
  emit(second, "program:update", { liveSlots: [] });
  assert.equal(room.activeDirectorId, primary.id);
  assert.equal(room.cameras.has(second.id), false);
  assert.deepEqual(room.liveSlots, [2, 5]);
});

test("lock revokes the second Director and its QR immediately, without changing Program", () => {
  const { room, primary, emit, unlock, join } = setup();
  const token = unlock();
  const second = join();
  room.liveSlots = [4];
  emit(second, "director:sharing", { unlocked: false });
  assert.equal(room.directorControllers.unlocked, true);
  emit(primary, "director:sharing", { unlocked: false });
  assert.equal(room.directorControllers.controllerId, null);
  assert.equal(room.directorControllers.validInvite(token), false);
  assert.equal(second.ws.readyState, 3);
  assert.equal(second.sent.at(-1).event, "controller:denied");
  assert.deepEqual(room.liveSlots, [4]);
  assert.notEqual(join("replacement", token).role, "controller");
});

test("expired or renewed QR codes cannot admit a controller", async () => {
  const { room, primary, emit, unlock, join } = setup();
  const old = unlock();
  emit(primary, "director:sharing", { unlocked: true, renew: true });
  assert.equal(room.directorControllers.validInvite(old), false);
  room.directorControllers.invite.expiresAt = Date.now() - 1;
  assert.notEqual(join().role, "controller");
  const response = await room.fetch(new Request("https://studio.test/signal", { headers: { Upgrade: "websocket", "X-ScenePilot-Controller-Token": old } }));
  assert.equal(response.status, 403);
});

test("commands are allowlisted, revision checked, delivered only to primary and never replayed", () => {
  const { room, session, primary, emit, unlock, join } = setup();
  unlock(); const second = join();
  const camera = session("camera", { role: "camera" });
  emit(primary, "controller:state", { revision: 5, preview: 2, sources: [{ id: 2, name: "Camera 2", secret: "private" }], secret: "private" });
  assert.equal(second.sent.at(-1).payload.secret, undefined);
  assert.equal(second.sent.at(-1).payload.sources[0].secret, undefined);
  const base = primary.sent.length;
  emit(second, "controller:command", { id: "take-one", revision: 4, action: "take" });
  assert.equal(primary.sent.length, base);
  assert.ok(second.sent.some(message => message.event === "controller:command-result" && message.payload.error));
  emit(second, "controller:command", { id: "invalid", revision: 5, action: "delete-account" });
  emit(camera, "controller:command", { id: "camera", revision: 5, action: "take" });
  assert.equal(primary.sent.length, base);
  emit(second, "controller:command", { id: "take-one", revision: 5, action: "take", target: camera.id });
  emit(second, "controller:command", { id: "take-one", revision: 5, action: "take" });
  assert.equal(primary.sent.length, base + 1);
  assert.deepEqual(primary.sent.at(-1), { event: "controller:command", payload: { action: "take", id: "take-one", revision: 5 } });
  assert.equal(camera.sent.length, 0);
  assert.equal(room.activeDirectorId, primary.id);
});

test("controller media signals cannot reach camera or unrelated sessions", () => {
  const { session, primary, emit, unlock, join } = setup();
  unlock(); const second = join();
  const camera = session("camera", { role: "camera" });
  emit(primary, "controller:offer", { description: { type: "offer", sdp: "test" }, target: camera.id });
  assert.equal(second.sent.at(-1).event, "controller:offer");
  assert.equal(camera.sent.length, 0);
  const before = primary.sent.length;
  emit(camera, "controller:answer", { description: { type: "answer" } });
  emit(second, "controller:offer", { description: { type: "offer" } });
  assert.equal(primary.sent.length, before);
  emit(second, "controller:answer", { description: { type: "answer" } });
  assert.equal(primary.sent.at(-1).event, "controller:answer");
});

test("controller disconnect releases its place; primary disconnect revokes all delegated access", () => {
  const { room, primary, unlock, join } = setup();
  const token = unlock(); const second = join();
  room.removeSession(second);
  assert.equal(room.directorControllers.controllerId, null);
  const replacement = join("replacement", token);
  assert.equal(replacement.role, "controller");
  room.removeSession(primary);
  assert.equal(room.directorControllers.unlocked, false);
  assert.equal(replacement.ws.readyState, 3);
  assert.equal(room.directorControllers.validInvite(token), false);
});

test("controller route uses network plus room namespace and strips spoofed identity headers", async () => {
  let forwarded;
  let namespace;
  const env = { DB: {}, ROOMS: {
    idFromName: name => { namespace = name; return name; },
    get: () => ({ fetch: request => { forwarded = request; return new Response("validated in room"); } })
  } };
  const response = await worker.fetch(new Request("https://studio.test/signal?network=company-a&room=production&controller=scoped-invite", {
    headers: { "X-ScenePilot-Can-Direct": "1", "X-ScenePilot-User-Id": "owner", "X-ScenePilot-Display-Name": "Owner" }
  }), env);
  assert.equal(response.status, 200);
  assert.equal(namespace, "company-a:production");
  assert.equal(forwarded.headers.get("X-ScenePilot-Can-Direct"), "0");
  assert.equal(forwarded.headers.get("X-ScenePilot-User-Id"), null);
  assert.equal(forwarded.headers.get("X-ScenePilot-Display-Name"), null);
  assert.equal(forwarded.headers.get("X-ScenePilot-Controller-Token"), "scoped-invite");
});
