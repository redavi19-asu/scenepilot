import {useEffect,useRef,useState} from "react";
import {socket} from "./socket.js";
import {apiFetch} from "./runtimeApi.js";
export default function GuestTalkback({guest,network,room,onPrivateChange}){
  const [status,setStatus]=useState("idle"),[error,setError]=useState("");
  const current=useRef(null),audio=useRef(null);
  const stop=(notify=true)=>{
    const r=current.current;current.current=null;
    if(r){if(notify)socket.emit("guest-talk:end",{target:r.id});r.peer?.close();r.stream?.getTracks().forEach(t=>t.stop());}
    if(audio.current)audio.current.srcObject=null;
    onPrivateChange(false);setStatus("idle");
  };
  useEffect(()=>{
    const answer=async p=>{const r=current.current;if(!r||r.id!==p.from)return;try{await r.peer.setRemoteDescription(p.description);for(const c of r.pending)await r.peer.addIceCandidate(c);r.pending=[];setStatus("connected");}catch(e){setError(e.message);stop();}};
    const ice=async p=>{const r=current.current;if(!r||r.id!==p.from||!p.candidate)return;try{if(r.peer?.remoteDescription)await r.peer.addIceCandidate(p.candidate);else r.pending.push(p.candidate);}catch(e){setError(e.message);}};
    const end=p=>{if(current.current?.id===p.from)stop(false);};
    const disconnect=()=>stop(false);
    socket.on("guest-talk:answer",answer);socket.on("guest-talk:ice",ice);socket.on("guest-talk:end",end);socket.on("disconnect",disconnect);
    return()=>{socket.off("guest-talk:answer",answer);socket.off("guest-talk:ice",ice);socket.off("guest-talk:end",end);socket.off("disconnect",disconnect);stop();};
  },[guest.id,network,room]);
  useEffect(()=>{if(guest.status!=="waiting")stop();},[guest.status]);
  async function start(){
    if(current.current||guest.status!=="waiting")return;
    setError("");setStatus("connecting");onPrivateChange(true);
    const r={id:guest.id,pending:[]};current.current=r;
    try{
      const res=await apiFetch("/api/media/ice",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({network,room})});
      if(!res.ok)throw Error("Private audio relay unavailable");
      const config=await res.json();
      r.stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true},video:false});
      if(current.current!==r){r.stream.getTracks().forEach(t=>t.stop());return;}
      r.peer=new RTCPeerConnection({iceServers:config.iceServers});
      r.peer.onicecandidate=e=>{if(e.candidate&&current.current===r)socket.emit("guest-talk:ice",{target:r.id,candidate:e.candidate});};
      r.peer.ontrack=e=>{if(audio.current&&current.current===r){audio.current.srcObject=new MediaStream([e.track]);audio.current.play().catch(()=>setError("Tap the audio player to listen."));}};
      r.peer.onconnectionstatechange=()=>{if(current.current===r&&["failed","closed"].includes(r.peer.connectionState)){setError("Private audio disconnected");stop();}};
      for(const t of r.stream.getAudioTracks())r.peer.addTrack(t,r.stream);
      await r.peer.setLocalDescription(await r.peer.createOffer());
      if(current.current===r)socket.emit("guest-talk:offer",{target:r.id,description:r.peer.localDescription});
    }catch(e){if(current.current===r){setError(e.message);stop();}}
  }
  return <div><button disabled={guest.status!=="waiting"} onClick={status==="idle"?start:()=>stop()}>{status==="idle"?"Private talk":status==="connecting"?"Cancel private talk":"End private talk"}</button><audio ref={audio} autoPlay controls={status==="connected"}/>{status!=="idle"&&<small>Private channel — wear headphones. Director program microphone muted.</small>}{error&&<p role="alert">{error}</p>}</div>;
}
