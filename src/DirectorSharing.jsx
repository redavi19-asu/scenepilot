import { useEffect, useState } from "react";
import { LockKeyhole, LockKeyholeOpen, QrCode, X, Copy } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { publicOrigin } from "./runtimeApi";
import "./director-controls.css";

export default function DirectorSharing({ sharing, network, room, disabled }) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open]);
  const expiresAt = sharing.invite?.expiresAt || 0;
  const active = expiresAt > now;
  // The capability stays in the fragment: it is never sent in HTTP requests,
  // analytics or Referer headers. Only room signaling receives it over WSS.
  const query = new URLSearchParams({ controller: "1", network: network || "", room });
  const url = sharing.invite ? `${publicOrigin()}/director-open?${query}#invite=${encodeURIComponent(sharing.invite.token)}` : "";
  return <>
    <section className="director-sharing" aria-label="Director session controls">
      <span>{sharing.unlocked ? <LockKeyholeOpen size={19}/> : <LockKeyhole size={19}/>}<strong>DIRECTOR CONTROLS {sharing.unlocked ? "UNLOCKED" : "LOCKED"}</strong></span>
      <button type="button" role="switch" aria-checked={sharing.unlocked} aria-label="Unlock Director controls" disabled={disabled || !network} onClick={() => { setOpen(false); sharing.setUnlocked(!sharing.unlocked); }}>{sharing.unlocked ? "LOCK CONTROLS" : "UNLOCK FOR SECOND DIRECTOR"}</button>
      <button type="button" disabled={!sharing.unlocked || disabled} onClick={() => { setNow(Date.now()); setOpen(true); }}><QrCode size={17}/> ADD SECOND DIRECTOR</button>
      <small role="status">{sharing.error || (sharing.controllerId ? "2 DIRECTORS CONNECTED" : sharing.unlocked ? "Ready for a second Director" : "Only this Director can operate the session")}</small>
    </section>
    {open && sharing.unlocked && <div className="director-invite-backdrop" onClick={() => setOpen(false)}>
      <section className="director-invite-card" role="dialog" aria-modal="true" aria-labelledby="director-invite-title" onClick={event => event.stopPropagation()}>
        <button type="button" className="director-invite-close" aria-label="Close Director QR code" onClick={() => setOpen(false)} autoFocus><X size={24}/></button>
        <h2 id="director-invite-title">Add a second Director</h2>
        <p>Scan this code on the second device. You can watch Program full size while they operate Preview, TAKE and the shot controls.</p>
        {active && url ? <div className="director-invite-qr"><QRCodeSVG value={url} size={230} level="M" marginSize={3}/></div> : <p role="status">This invite has expired. Create a new code below.</p>}
        <p>{sharing.controllerId ? "Second Director connected. Lock controls to remove access." : active ? `Invite expires in ${Math.max(1, Math.ceil((expiresAt - now) / 60000))} minutes. Two Directors maximum.` : "Controls remain unlocked until you lock them."}</p>
        <div className="director-invite-actions"><button type="button" disabled={!active} onClick={async () => { try { await navigator.clipboard.writeText(url); setCopied(true); } catch { setCopied(false); } }}>{copied ? "COPIED" : <><Copy size={16}/> COPY INVITE</>}</button><button type="button" onClick={() => { sharing.renew(); setNow(Date.now()); setCopied(false); }}>NEW QR CODE</button></div>
        {active && <p><a href={`${publicOrigin()}/app?${query}#invite=${encodeURIComponent(sharing.invite.token)}`} target="_blank" rel="noopener noreferrer">Open second Director in a browser</a></p>}
        <button type="button" onClick={() => { sharing.setUnlocked(false); setOpen(false); }}>LOCK DIRECTOR CONTROLS</button>
      </section>
    </div>}
  </>;
}
