import { useEffect, useRef, useState } from "react";
import { apiFetch, signalUrl } from "./runtimeApi.js";

export default function PublicGuest() {
  const [name,setName]=useState("");
  const [mode,setMode]=useState("video");
  const [status,setStatus]=useState("idle");
  const [error,setError]=useState("");
  const [messages,setMessages]=useState([]),[draft,setDraft]=useState(""),[invited,setInvited]=useState(false);
  const resources=useRef({});
  const preview=useRef(null);
  function stop(){
    const r=resources.current;
    clearInterval(r.timer); r.peer?.close(); r.ws?.close();
    r.stream?.getTracks().forEach(t=>t.stop()); resources.current={};
  }
  useEffect(()=>()=>stop(),[]);
  async function join(){
    setError("");setStatus("connecting");
    const r={}; resources.current=r;
    try {
      const q=new URLSearchParams(location.search);
      const network=q.get("network"),room=q.get("room"),join=q.get("join");
      if(!network||!room||!join?.startsWith("guest_")) throw Error("Invalid guest invitation.");
      const response=await apiFetch("/api/media/ice",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({network,room,join})});
      if(!response.ok) throw Error("Invitation expired or media service unavailable.");
      const config=await response.json();
      r.config=config;
      if(resources.current!==r)return;
      r.ws=new WebSocket(signalUrl({room,network,joinToken:join}));
      const send=(event,payload)=>{if(r.ws.readyState===WebSocket.OPEN)r.ws.send(JSON.stringify({event,payload}));};
      let pending=[], target=null;
      r.send=send;
      r.ws.onopen=()=>{send("audience:join",{name});r.timer=setInterval(()=>send("session:heartbeat",{}),5000);};
      r.ws.onmessage=async e=>{
        try{
          const {event,payload}=JSON.parse(e.data);
          if(event==="audience:ready"){setMessages(payload.messages||[]);setStatus("audience");}
          if(event==="audience:history")setMessages(payload);
          if(event==="audience:message")setMessages(old=>[...old,payload].slice(-100));
          if(event==="audience:invited")setInvited(true);
          if(event==="guest:status") {
            setStatus(payload.status);
            if(["ended","full"].includes(payload.status))stop();
          }
          if(event==="webrtc:offer"){
            r.peer?.close();target=payload.from;
            r.peer=new RTCPeerConnection({iceServers:config.iceServers});
            r.peer.onicecandidate=ev=>{if(ev.candidate)send("webrtc:ice",{target,candidate:ev.candidate});};
            await r.peer.setRemoteDescription(payload.offer);
            for(const t of r.stream.getTracks()){
              const tr=r.peer.getTransceivers().find(x=>x.receiver.track.kind===t.kind);
              if(tr){await tr.sender.replaceTrack(t);tr.direction="sendonly";}
            }
            for(const c of pending)await r.peer.addIceCandidate(c);
            pending=[];
            await r.peer.setLocalDescription(await r.peer.createAnswer());
            send("webrtc:answer",{target,answer:r.peer.localDescription});
          }
          if(event==="webrtc:ice"&&payload.candidate){
            if(r.peer?.remoteDescription)await r.peer.addIceCandidate(payload.candidate);
            else pending.push(payload.candidate);
          }
        }catch(e){setError(e.message);}
      };
      r.ws.onclose=()=>{if(resources.current===r){stop();setStatus("ended");}};
      r.ws.onerror=()=>setError("Connection failed. Leave and try again.");
    }catch(e){stop();setError(e.message);setStatus("idle");}
  }
  async function requestGuest(){
    const r=resources.current;
    setError("");
    try{
      r.stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true},video:mode==="video"});
      if(resources.current!==r){r.stream.getTracks().forEach(t=>t.stop());return;}
      if(preview.current)preview.current.srcObject=r.stream;
      r.send("guest:join",{name,mode});setInvited(false);
    }catch(e){setError(e.message);}
  }
  function post(e){e.preventDefault();const text=draft.trim();if(!text)return;resources.current.send?.("audience:chat",{text});setDraft("");}
  return <main className="sp-auth-shell"><div className="sp-auth-card">
    <h1>Join the live show</h1><p>Powered by Urban Director Studio</p>
    <video ref={preview} autoPlay playsInline muted style={{width:"100%",display:mode==="video"&&status!=="idle"?"block":"none"}}/>
    {["idle","ended","full"].includes(status)?<>
      <label>Display name<input value={name} maxLength={60} onChange={e=>setName(e.target.value)}/></label>
      <label>Join with<select value={mode} onChange={e=>setMode(e.target.value)}><option value="video">Video and audio</option><option value="audio">Audio only</option></select></label>
      <p>By joining, you consent to your selected camera and microphone being broadcast and potentially recorded when the director puts you on air. You may leave at any time.</p>
      <button disabled={!name.trim()} onClick={join}>Join audience chat</button>
    </>:<><p role="status">{status==="audience"?"Audience chat connected.":status==="waiting"?"Waiting for the director.":status==="admitted"?"Connected to the director. You may be broadcast.":"Connecting…"}</p><button onClick={()=>{stop();setStatus("idle");}}>Leave</button></>}
    {["audience","waiting","admitted"].includes(status)&&<section><h2>Live audience chat</h2><div role="log" style={{maxHeight:240,overflow:"auto"}}>{messages.map(m=><p key={m.id}><strong>{m.name}: </strong>{m.text}</p>)}</div><form onSubmit={post}><input aria-label="Message" value={draft} maxLength={500} onChange={e=>setDraft(e.target.value)}/><button type="submit">Send</button></form>{status==="audience"&&<><p>{invited?"The director invited you to join!":"Want to appear on the show?"}</p><select aria-label="Guest mode" value={mode} onChange={e=>setMode(e.target.value)}><option value="video">Video and audio</option><option value="audio">Audio only</option></select><button onClick={requestGuest}>＋ Request to join live</button></>}</section>}
    {error&&<p role="alert">{error}</p>}
  </div></main>;
}
