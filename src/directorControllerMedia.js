import { createPeerConnection } from "./webrtc";

// Separate signaling namespace keeps Program monitoring away from camera peers.
export function controllerMediaPeer(socket, { iceServers, onTrack, onState } = {}) {
  const pendingIce = [];
  const peer = createPeerConnection({
    iceServers, onTrack, onConnectionState: onState,
    onIceCandidate: candidate => socket.emit("controller:ice", { candidate: candidate.toJSON?.() || candidate })
  });
  return {
    peer,
    async description(description) {
      await peer.setRemoteDescription(description);
      for (const candidate of pendingIce.splice(0)) await peer.addIceCandidate(candidate);
    },
    async ice(candidate) {
      if (!candidate) return;
      if (peer.remoteDescription) await peer.addIceCandidate(candidate);
      else pendingIce.push(candidate);
    },
    close() { peer.close(); }
  };
}
