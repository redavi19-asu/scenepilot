import { useEffect, useRef, useState } from "react";
import { Maximize2, X, RefreshCw } from "lucide-react";
import { ScenePilotSocket } from "./socket";
import { controllerMediaPeer } from "./directorControllerMedia";
import { DIRECTOR_LAYOUTS, DIRECTOR_TRANSITIONS } from "../shared/directorControl.js";
import "./director-controls.css";

export function DirectorAppHandoff() {
  const params = new URLSearchParams(window.location.search);
  const query = new URLSearchParams({ controller: "1", network: params.get("network") || "", room: params.get("room") || "" });
  const invite = new URLSearchParams(window.location.hash.slice(1)).get("invite") || "";
  const fragment = `#invite=${encodeURIComponent(invite)}`;
  const appUrl = `urbandirectorstudio://controller?${query}${fragment}`;
  useEffect(() => {
    const timer = setTimeout(() => window.location.assign(appUrl), 150);
    return () => clearTimeout(timer);
  }, [appUrl]);
  return <main className="second-director"><section className="director-invite-card" style={{margin:"10vh auto"}}><h1>Join as second Director</h1><p>Open Urban Director Studio on this device, or operate this session in your browser.</p><div className="director-invite-actions"><button type="button" onClick={() => window.location.assign(appUrl)}>OPEN IN APP</button><button type="button" onClick={() => window.location.assign(`/app?${query}${fragment}`)}>CONTINUE IN BROWSER</button></div></section></main>;
}

function ControllerVideo({ stream }) {
  const video = useRef(null);
  useEffect(() => {
    const element = video.current;
    element.srcObject = stream || null;
    if (stream) void element.play().catch(() => {});
    return () => { element.srcObject = null; };
  }, [stream]);
  return <video ref={video} autoPlay muted playsInline/>;
}

export default function DirectorController() {
  const params = new URLSearchParams(window.location.search);
  const network = params.get("network") || "";
  const room = params.get("room") || "";
  const [token, setToken] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get("invite") || "");
  const socketRef = useRef(null);
  const [snapshot, setSnapshot] = useState(null);
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState(() => network && room && token ? "Connecting to the first Director…" : "Scan the QR code beside the first Director’s lock to join this session.");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(null);
  const pendingRef = useRef(null);
  const [program, setProgram] = useState(null);
  const [preview, setPreview] = useState(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const update = () => setToken(new URLSearchParams(window.location.hash.slice(1)).get("invite") || "");
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const prior = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const escape = event => { if (event.key === "Escape") setExpanded(false); };
    window.addEventListener("keydown", escape);
    return () => { document.body.style.overflow = prior; window.removeEventListener("keydown", escape); };
  }, [expanded]);

  useEffect(() => {
    if (!network || !room || !token) return;
    let media = null;
    let disposed = false;
    let generation = 0;
    let previewStreamId = "";
    let failedConnections = 0;
    const earlyIce = [];
    const controller = new ScenePilotSocket();
    controller.controllerToken = token;
    socketRef.current = controller;
    const resetMedia = () => { generation += 1; media?.close(); media = null; setProgram(null); setPreview(null); };
    controller.on("connect", () => {
      failedConnections = 0;
      setStatus("Requesting second Director access…");
      controller.emit("controller:join");
    });
    controller.on("disconnect", () => {
      setConnected(false); setSnapshot(null); setPending(null); pendingRef.current = null;
      resetMedia();
      failedConnections += 1;
      if (failedConnections >= 3) {
        controller.disconnect();
        setStatus("Unable to join. The invite may have expired or the first Director is offline. Ask for a new QR code, then try again.");
      } else setStatus("Disconnected. Reconnecting to the room…");
    });
    controller.on("controller:denied", payload => {
      setStatus(payload.message); setConnected(false); setSnapshot(null);
      setPending(null); pendingRef.current = null;
      resetMedia(); controller.disconnect();
    });
    controller.on("controller:granted", () => {
      setConnected(true); setError(""); setStatus("SECOND DIRECTOR CONNECTED");
    });
    controller.on("controller:state", next => setSnapshot(next));
    controller.on("controller:command-result", result => {
      if (result.id !== pendingRef.current) return;
      setError(result.error || ""); setPending(null); pendingRef.current = null;
    });
    controller.on("controller:offer", async payload => {
      resetMedia();
      const attempt = generation;
      previewStreamId = payload.previewStreamId;
      try {
        media = controllerMediaPeer(controller, {
          iceServers: payload.iceServers,
          onTrack: stream => {
            if (attempt !== generation || disposed) return;
            if (stream.id === previewStreamId) setPreview(stream);
            else setProgram(stream);
          },
          onState: state => {
            if (attempt !== generation || disposed) return;
            if (state === "failed") setError("Video interrupted. Tap Reconnect video. Shot controls are still available.");
            else if (state === "connected") setError("");
          }
        });
        const current = media;
        await current.description(payload.description);
        for (const candidate of earlyIce.splice(0)) await current.ice(candidate);
        const answer = await current.peer.createAnswer();
        await current.peer.setLocalDescription(answer);
        if (attempt === generation && !disposed) controller.emit("controller:answer", { description: current.peer.localDescription.toJSON() });
      } catch (failure) {
        if (attempt === generation && !disposed) setError(failure.message || "Unable to receive Program video.");
      }
    });
    controller.on("controller:ice", payload => {
      if (media) void media.ice(payload.candidate).catch(() => {});
      else if (earlyIce.length < 100) earlyIce.push(payload.candidate);
    });
    controller.setNetwork(network).setRoom(room).connect();
    return () => { disposed = true; generation += 1; media?.close(); controller.disconnect(); controller.off(); socketRef.current = null; };
  }, [network, room, token]);

  useEffect(() => {
    if (!pending) return;
    // Never queue or automatically repeat TAKE after a network interruption.
    const timer = setTimeout(() => {
      pendingRef.current = null; setPending(null);
      setError("No confirmation from the first Director. Check Program before trying again.");
    }, 8000);
    return () => clearTimeout(timer);
  }, [pending]);

  function send(action, value) {
    if (!connected || !socketRef.current?.connected || !snapshot || pendingRef.current) return;
    const id = crypto.randomUUID();
    pendingRef.current = id; setPending(id); setError("");
    socketRef.current.emit("controller:command", { action, value, id, revision: snapshot.revision });
  }
  const disabled = !connected || !snapshot || Boolean(pending);
  const sourceName = id => snapshot?.sources.find(source => source.id === id)?.name || (id ? String(id).toUpperCase() : "EMPTY");
  return <main className="second-director">
    <header><div><small>URBAN DIRECTOR STUDIO</small><h1>Second Director</h1><span>Room {room}</span></div><div role="status">{status}</div></header>
    <p>The first Director hosts Program. These controls operate the same live session.</p>
    {!connected && <button type="button" onClick={() => window.location.reload()}>RETRY CONNECTION</button>}
    {error && <p className="controller-error" role="alert">{error}</p>}
    <div className="controller-monitors">
      <section><h2>PREVIEW · {sourceName(snapshot?.preview)}</h2><div className="controller-video"><ControllerVideo stream={preview}/>{!preview && <span>Waiting for Preview video</span>}</div></section>
      <section><div className="controller-program-heading"><h2>PROGRAM · {snapshot?.standby ? "STANDBY" : sourceName(snapshot?.programComposition.primary)}</h2><button type="button" onClick={() => setExpanded(true)}><Maximize2 size={17}/> FULL SIZE</button></div><div className={`controller-video ${expanded ? "controller-video-expanded" : ""}`}><ControllerVideo stream={program}/>{!program && <span>Waiting for Program video</span>}{expanded && <button type="button" className="program-exit-fullsize" onClick={() => setExpanded(false)} autoFocus><X size={22}/> EXIT FULL SIZE</button>}</div></section>
    </div>
    <div className="controller-shot-actions"><button type="button" className="controller-take" disabled={disabled || !snapshot?.preview} onClick={() => send("take")}>TAKE</button><button type="button" disabled={disabled} aria-pressed={snapshot?.standby || false} onClick={() => send("standby", !snapshot.standby)}>{snapshot?.standby ? "RETURN TO PROGRAM" : "STANDBY"}</button><button type="button" disabled={!connected} onClick={() => socketRef.current?.emit("controller:ready")}><RefreshCw size={16}/> Reconnect video</button></div>
    <section className="controller-sources"><h2>CHOOSE PREVIEW</h2><div>{snapshot?.sources.map(source => <button type="button" disabled={disabled} key={source.id} aria-pressed={snapshot.preview === source.id} onClick={() => send("preview", source.id)}>{source.name}{snapshot.programComposition.primary === source.id && <small>ON PROGRAM</small>}</button>)}</div>{!snapshot?.sources.length && <p>No sources connected. Add a camera on the first Director.</p>}</section>
    <fieldset disabled={disabled} className="controller-settings"><legend>Shot controls</legend>
      <label>Layout<select value={snapshot?.compositionMode || "single"} onChange={event => send("layout", event.target.value)}>{DIRECTOR_LAYOUTS.map(value => <option key={value} value={value}>{value === "nine" ? "9-CAM" : value.toUpperCase()}</option>)}</select></label>
      <label>Second picture<select value={snapshot?.secondaryPreview || ""} onChange={event => send("secondary", event.target.value === "director" || event.target.value === "screen-share" ? event.target.value : Number(event.target.value))}><option value="" disabled>Choose a source</option>{snapshot?.sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}</select></label>
      <label>Transition<select value={snapshot?.transition || "CUT"} onChange={event => send("transition", event.target.value)}>{DIRECTOR_TRANSITIONS.map(value => <option key={value}>{value}</option>)}</select></label>
      <label>Duration<select value={snapshot?.duration ?? 500} onChange={event => send("duration", Number(event.target.value))}>{[...new Set([0, 250, 500, 750, 1000, 1500, 2000, snapshot?.duration ?? 500])].sort((a,b) => a-b).map(value => <option key={value} value={value}>{value} ms</option>)}</select></label>
      <label>Main camera<select value={snapshot?.mainCamera || ""} onChange={event => send("main", event.target.value === "director" || event.target.value === "screen-share" ? event.target.value : Number(event.target.value))}><option value="" disabled>Choose a source</option>{snapshot?.sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}</select></label>
    </fieldset>
  </main>;
}
