import GuestTalkback from "./GuestTalkback.jsx";
import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";

// Director-only presentation layer. The caller must provide authenticated,
// server-authorized guest actions and a dedicated public guest invite URL.
// Never use a camera operator credential as a public guest invitation.
export default function GuestLobby({ inviteUrl = "", guests = [], onCreateInvite, onAdmit, onDisconnect, onMute, network, room, privateGuest, onPrivateChange }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action, ...args) {
    if (!action || busy) return;
    setBusy(true); setError("");
    try { await action(...args); }
    catch (e) { setError(e?.message || "Guest action failed."); }
    finally { setBusy(false); }
  }
  return (
    <section aria-label="Live guest lobby" className="guest-lobby">
      <h2>Live guests</h2>
      <button disabled={busy || !onCreateInvite} onClick={() => run(onCreateInvite)}>Create guest invitation</button>
      {inviteUrl && <div>
        <h3>Got something to say? Join us live!</h3>
        <QRCodeSVG value={inviteUrl} size={180} />
        <p>Video or audio only</p>
        <input aria-label="Guest invitation link" readOnly value={inviteUrl} />
        <button disabled={busy} onClick={() => run(() => navigator.clipboard.writeText(inviteUrl))}>Copy guest link</button>
      </div>}
      <h3>Waiting guests</h3>
      {guests.length === 0 && <p>No guests connected.</p>}
      {guests.map(guest => <div key={guest.id}>
        <strong>{guest.name || "Guest"}</strong>
        <span> {guest.mode === "audio" ? "Audio only" : "Video"} · {guest.status === "admitted" ? "Admitted — use Preview / TAKE" : "Waiting"}</span>
        {guest.status==="waiting" && (!privateGuest||privateGuest===guest.id) && <GuestTalkback guest={guest} network={network} room={room} onPrivateChange={active=>onPrivateChange(guest.id,active)}/>}
        {guest.status !== "admitted" && <button disabled={busy || !onAdmit || Boolean(privateGuest)} onClick={() => run(onAdmit, guest.id)}>Admit to studio</button>}
        {guest.status === "admitted" && <button disabled={busy || !onMute} onClick={() => run(onMute, guest.id, !guest.muted)}>{guest.muted ? "Unmute" : "Mute"}</button>}
        <button disabled={busy || !onDisconnect} onClick={() => run(onDisconnect, guest.id)}>Disconnect</button>
      </div>)}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
