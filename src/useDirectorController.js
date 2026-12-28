import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { socket } from "./socket";
import { getDirectorIceServers } from "./iceServers";
import { controllerMediaPeer } from "./directorControllerMedia";
import { sanitizeDirectorState } from "../shared/directorControl.js";

export function useDirectorController({ enabled, network, room, snapshot, command, getStreams, releasePreview }) {
  const [sharing, setSharing] = useState({ unlocked: false, controllerId: null, invite: null });
  const [error, setError] = useState("");
  const current = useRef({});
  const revision = useRef(0);
  const lastSnapshot = useRef("");
  const peerRef = useRef(null);
  const stateKey = JSON.stringify(sanitizeDirectorState(snapshot));
  useLayoutEffect(() => {
    current.current = { command, getStreams, releasePreview, snapshot: JSON.parse(stateKey) };
  });

  function publish() {
    const next = current.current.snapshot;
    const key = JSON.stringify(next);
    if (key !== lastSnapshot.current) {
      lastSnapshot.current = key;
      revision.current += 1;
    }
    socket.emit("controller:state", { ...next, revision: revision.current });
  }

  useEffect(() => {
    if (enabled && sharing.controllerId) publish();
  }, [enabled, stateKey, sharing.controllerId]);

  useEffect(() => {
    if (!enabled || !network) return;
    let generation = 0;
    const closePeer = () => {
      generation += 1;
      peerRef.current?.close();
      peerRef.current = null;
      current.current.releasePreview?.();
    };
    const handleSharing = next => {
      setSharing(next);
      setError("");
      if (!next.controllerId) closePeer();
    };
    const handleJoined = async () => {
      closePeer();
      const attempt = generation;
      publish();
      try {
        const streams = current.current.getStreams();
        const iceServers = await getDirectorIceServers({ network, room });
        if (attempt !== generation) return;
        const media = controllerMediaPeer(socket, { iceServers, onState: state => {
          if (state === "failed") setError("Second Director video interrupted. Reconnect from the second device.");
          else if (state === "connected") setError("");
        } });
        peerRef.current = media;
        for (const stream of [streams.program, streams.preview]) {
          stream?.getTracks().forEach(track => media.peer.addTrack(track, stream));
        }
        const offer = await media.peer.createOffer();
        await media.peer.setLocalDescription(offer);
        if (attempt !== generation) return;
        socket.emit("controller:offer", {
          description: media.peer.localDescription.toJSON(), iceServers,
          previewStreamId: streams.preview?.id || ""
        });
      } catch (failure) {
        if (attempt === generation) setError(failure.message || "Unable to share Program monitoring.");
      }
    };
    const handleCommand = payload => {
      if (payload.revision !== revision.current) {
        socket.emit("controller:command-result", { id: payload.id, error: "Controls changed. Review the current shot and try again." });
        publish();
        return;
      }
      let failure = "";
      flushSync(() => { failure = current.current.command(payload) || ""; });
      publish();
      socket.emit("controller:command-result", { id: payload.id, error: failure });
    };
    const handleAnswer = payload => { peerRef.current?.description(payload.description).catch(failure => setError(failure.message)); };
    const handleIce = payload => { peerRef.current?.ice(payload.candidate).catch(() => {}); };
    const handleDisconnect = () => {
      closePeer();
      setSharing({ unlocked: false, controllerId: null, invite: null });
    };
    socket.on("director:sharing", handleSharing);
    socket.on("controller:joined", handleJoined);
    socket.on("controller:left", closePeer);
    socket.on("controller:command", handleCommand);
    socket.on("controller:answer", handleAnswer);
    socket.on("controller:ice", handleIce);
    socket.on("disconnect", handleDisconnect);
    socket.on("director:denied", handleDisconnect);
    if (socket.connected) socket.emit("director:sharing", {});
    return () => {
      closePeer();
      socket.off("director:sharing", handleSharing);
      socket.off("controller:joined", handleJoined);
      socket.off("controller:left", closePeer);
      socket.off("controller:command", handleCommand);
      socket.off("controller:answer", handleAnswer);
      socket.off("controller:ice", handleIce);
      socket.off("disconnect", handleDisconnect);
      socket.off("director:denied", handleDisconnect);
    };
  }, [enabled, network, room]);

  return {
    ...sharing, error,
    setUnlocked: unlocked => socket.emit("director:sharing", { unlocked }),
    renew: () => socket.emit("director:sharing", { unlocked: true, renew: true })
  };
}
