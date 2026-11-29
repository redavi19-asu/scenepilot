import GuestLobby from "./GuestLobby.jsx";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  Radio, Circle, Mic2, Volume2, Wifi, BatteryFull,
  Settings, Maximize2, MonitorUp, Users, QrCode,
  Type, Layers, PictureInPicture2, Video, Camera,
  Smartphone, X, CircleHelp, RefreshCw, ZoomIn, ZoomOut, PhoneOff, ShieldCheck, Flashlight,
  Play, Save, Film, Minimize2, Maximize, Menu, LogOut, MessageSquare, RadioTower, Trash2,
  ChevronDown, Copy, Share2, Mail
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { Capacitor } from "@capacitor/core";
import { Device } from "@capacitor/device";
import { App as CapacitorApp } from "@capacitor/app";
import "./App.css";
import { createProgramAudioMixer, syncProgramAudioMixer, stopProgramAudioMixer } from "./programAudioMixer";
import Soundboard from "./Soundboard";
import StudioGuide, { StudioGuideWelcome } from "./StudioGuide";
import { usePopoutWorkspace, PopoutPortals, PopoutHandle } from "./PopoutMonitors";
import { screenCaptureError, validateScreenCapture } from "./screenCapture";
import { socket } from "./socket";
import { createPeerConnection, optimizeVideoSender, requireWebRTC, supportsWebRTC } from "./webrtc";
import { getDirectorIceServers } from "./iceServers";
import { batteryPercentage, cameraBatteryLabel, nativeCameraLink } from "./batteryTelemetry";
import { cameraClientId, cameraVideoStatus, withoutCameraSource, programCameraSlots, listenForProgramStatus } from "./cameraSession";
import { acquireDirectorCamera } from "./directorCameraSwitch";
import { cameraConstraints, cameraTorchSupported, queueCameraTrackChange, setTrackTorch } from "./cameraTrackControls";
import { disposeGraphicAsset, drawGraphicAsset, updateGraphicAsset } from "./programGraphicAssets";
import {
  smartGlassesSupportedHere,
  startSmartGlassesStream,
  stopSmartGlassesStream
} from "./smartGlasses";
const ReplayStudio = lazy(() => import("./ReplayStudio"));
const BroadcastPanel = lazy(() => import("./BroadcastPanel"));
const BroadcastGraphics = lazy(() => import("./BroadcastGraphics"));
import { apiFetch, publicOrigin } from "./runtimeApi";

const qualityProfiles = {
  "1080p": { width: 1920, height: 1080, fps: 30, label: "1080P" },
  "720p": { width: 1280, height: 720, fps: 30, label: "720P" },
  "auto": { width: 1280, height: 720, fps: 24, label: "AUTO" }
};

export function ScenePilotSplash({ cameraMode }) {
  return (
    <div className="scenepilot-splash" role="status" aria-label="Urban Director Studio loading">
      <div className="splash-orbit splash-orbit-one"/>
      <div className="splash-orbit splash-orbit-two"/>
      <div className="splash-orbit splash-orbit-three"/>
      <div className="splash-core">
        <div className="splash-mark"><Radio size={34}/></div>
        <strong>URBAN DIRECTOR STUDIO</strong>
        <span>{cameraMode ? "CAMERA LINK" : "LIVE PRODUCTION CONSOLE"}</span>
        <div className="splash-line"><i/></div>
        <small>{cameraMode ? "CONNECTING CAMERA" : "LOADING CONTROL ROOM"}</small>
      </div>
    </div>
  );
}

const DIRECTOR_SOURCE = "director";
const SCREEN_SOURCE = "screen-share";

const initialCameras = Array.from({ length: 9 }, (_, index) => ({
  id: index + 1,
  name: `CAM ${String(index + 1).padStart(2, "0")}`,
  status: "OFFLINE",
  battery: 0,
  signal: 0
}));

function LiveStreamVideo({ stream, className = "", muted = true }) {
  const videoRef = useRef(null);

  useEffect(() => {
    const element = videoRef.current;
    if (!element) return;

    if (!stream) {
      if (element.srcObject) element.srcObject = null;
      return;
    }

    if (element.srcObject !== stream) {
      element.srcObject = stream;
    }

    element.play?.().catch(() => {});

    return () => {
      if (element.srcObject === stream) {
        element.srcObject = null;
      }
    };
  }, [stream]);

  return (
    <video
      ref={videoRef}
      autoPlay
      playsInline
      muted={muted}
      className={className}
    />
  );
}

function App({ user = null, onLogout = null, onDeleteAccount = null, cameraSignalTicket = "" }) {
  const isOwner = user?.role === "owner";
  const [showSplash, setShowSplash] = useState(true);
  const [cameras] = useState(initialCameras);
  const [demoStills, setDemoStills] = useState({});
  const demoUrlsRef = useRef({});
  const [demoSlotId, setDemoSlotId] = useState(9);
  const [demoStatus, setDemoStatus] = useState("");
  const [_program, setProgram] = useState(null);
  const [preview, setPreview] = useState(null);
  const [transition, setTransition] = useState("DISSOLVE");
  const [duration, setDuration] = useState(500);
  const [mobilePanels, setMobilePanels] = useState(() => ({
    sources: !window.matchMedia?.("(max-width: 760px)").matches,
    transition: false,
    audio: false,
    soundboard: false,
    remoteCamera: false,
    layout: false,
    recording: false,
    replay: false
  }));
  const [recording, setRecording] = useState(false);
  const [recordMode, setRecordMode] = useState(isOwner ? "both" : "iso");
  const [recordStatus, setRecordStatus] = useState("READY");
  const [recordBufferedBytes, setRecordBufferedBytes] = useState(0);
  const [pendingProgramMaster, setPendingProgramMaster] = useState(null);
  const [standby, setStandby] = useState(false);
  const standbyRef = useRef(false);
  const programCompositeAudioTracksRef = useRef([]);
  const programAudioMixerRef = useRef(null);
  const [programAudioStatus, setProgramAudioStatus] = useState("AUDIO MIXER STANDBY");
  const productionRecordersRef = useRef([]);
  const productionChunksRef = useRef([]);
  const recordingBufferedBytesRef = useRef(0);
  const recordingBufferUiAtRef = useRef(0);
  const programCanvasRef = useRef(null);
  const programCompositeStreamRef = useRef(null);
  const programRenderFrameRef = useRef(0);
  const programVideoElementsRef = useRef({});
  const graphicsAssetsRef = useRef({ logo: null, topic: null });
  const programLastFrameRef = useRef(null);
  const programTransitionStateRef = useRef({ key: 0, startedAt: 0, duration: 0, type: "CUT" });
  const graphicsStateRef = useRef({
    graphics: {
      live: false,
      lowerThird: false,
      ticker: false,
      countdown: false,
      topic: false,
      logo: false,
      headline: "",
      subheadline: "",
      tickerText: "",
      countdownLabel: "",
      logoText: "UDS",
      topicSide: "right"
    },
    remaining: 0,
    topicImage: "",
    logoImage: ""
  });
  const [showJoin, setShowJoin] = useState(false);
  const [showGuests,setShowGuests]=useState(false);
  const [guestInvite,setGuestInvite]=useState("");
  const [guests,setGuests]=useState([]);
  const [guestError,setGuestError]=useState("");
  const [privateGuest,setPrivateGuest]=useState(null);
  const [audienceMessages,setAudienceMessages]=useState([]),[audienceDraft,setAudienceDraft]=useState("");
  const [cameraShareMenuOpen, setCameraShareMenuOpen] = useState(false);
  const [cameraInvite, setCameraInvite] = useState(null);
  const [cameraInviteStatus, setCameraInviteStatus] = useState("");
  const [showCamera] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("camera") === "1";
  });
  const [cameraSetupOpen, setCameraSetupOpen] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("camera") === "1";
  });
  const [cameraSetupBusy, setCameraSetupBusy] = useState(false);
  const [stream, setStream] = useState(null);
  const cameraVideo = useRef(null);
  const peers = useRef({});
  const pendingIce = useRef({});
  const cameraLastOfferAtRef = useRef(0);
  const cameraRecoveryTimerRef = useRef(null);
  const [remoteStreams, setRemoteStreams] = useState({});
  const [wirelessCameras, setWirelessCameras] = useState([]);
  const wirelessCamerasRef = useRef([]);
  const [signalStatus, setSignalStatus] = useState("OFFLINE");
  const [mediaRelayLimited, setMediaRelayLimited] = useState(false);
  useEffect(() => {
    const handler = event => setMediaRelayLimited(event.detail?.available === false);
    window.addEventListener("scenepilot:relay-health", handler);
    return () => window.removeEventListener("scenepilot:relay-health", handler);
  }, []);
  const [directorLockMessage, setDirectorLockMessage] = useState("");
  const [cameraLinkError, setCameraLinkError] = useState("");
  const cameraVideoSupported = supportsWebRTC();
  const [isOnAir, setIsOnAir] = useState(false);
  const [cameraRegistered, setCameraRegistered] = useState(false);
  const [cameraMediaConnected, setCameraMediaConnected] = useState(false);
  const [assignedSlot, setAssignedSlot] = useState(1);
  const assignedSlotRef = useRef(1);
  const [cameraName, setCameraName] = useState("USER");
  const [qualityProfile, setQualityProfile] = useState("auto");
  const [showTips, setShowTips] = useState(false);
  const [directorMenuOpen, setDirectorMenuOpen] = useState(false);
  const [secondaryToolAlert, setSecondaryToolAlert] = useState(null);
  const [showCallShield, setShowCallShield] = useState(false);
  const [liveShieldEnabled, setLiveShieldEnabled] = useState(false);
  const [telemetryAllowed, setTelemetryAllowed] = useState(false);
  const [cameraTelemetry, setCameraTelemetry] = useState({
    battery: null,
    charging: null,
    network: null,
    batterySupported: Boolean(navigator.getBattery || Capacitor.isNativePlatform()),
    networkSupported: Boolean(
      navigator.connection ||
      navigator.mozConnection ||
      navigator.webkitConnection
    ),
    status: "NOT SHARED"
  });
  const wakeLock = useRef(null);
  const [cameraInterrupted, setCameraInterrupted] = useState(false);
  const [cameraResumeStatus, setCameraResumeStatus] = useState("");
  const reconnectTimers = useRef({});
  const directorLinkStatsRef = useRef({});
  const audioElements = useRef({});
  const [soundboardStream, setSoundboardStream] = useState(null);
  const [masterAudioSource, setMasterAudioSource] = useState("mix");
  const [cameraAudio, setCameraAudio] = useState({});
  const [cameraNames, setCameraNames] = useState({});
  const [showSetNames, setShowSetNames] = useState(false);
  const [draftCameraNames, setDraftCameraNames] = useState({});
  const [mainCamera, setMainCamera] = useState(null);
  const [directorStream, setDirectorStream] = useState(null);
  const [screenStream, setScreenStream] = useState(null);
  const screenStreamRef = useRef(null);
  const [screenShareStatus, setScreenShareStatus] = useState("SCREEN SHARE OFF");
  const [socialPlatform,setSocialPlatform]=useState("TikTok");
  const [socialReturn,setSocialReturn]=useState(false);
  const [socialConfirmed,setSocialConfirmed]=useState(false);
  const directorStreamRef = useRef(null);
  const directorCameraSwitchingRef = useRef(false);
  const [directorFacingMode, setDirectorFacingMode] = useState("user");
  const [directorCameraStatus, setDirectorCameraStatus] = useState("OFF");
  const [previewDirty, setPreviewDirty] = useState(false);
  const [programTransition, setProgramTransition] = useState({
    type: "CUT",
    duration: 0,
    key: 0
  });
  const [facingMode, setFacingMode] = useState("environment");
  const [zoomRange, setZoomRange] = useState(null);
  const [zoomValue, setZoomValue] = useState(1);
  const zoomValueRef = useRef(1);
  const zoomHoldTimer = useRef(null);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const torchRequestedRef = useRef(false);
  const [remoteTorchState, setRemoteTorchState] = useState({});
  const [selectedRemoteCameraId, setSelectedRemoteCameraId] = useState(null);
  const [operatorControlsCollapsed, setOperatorControlsCollapsed] = useState(false);
  const [operatorCommsAlert, setOperatorCommsAlert] = useState(null);
  const [videoInputs, setVideoInputs] = useState([]);
  const [audioInputs, setAudioInputs] = useState([]);
  const [selectedVideoDevice, setSelectedVideoDevice] = useState("");
  const [selectedAudioDevice, setSelectedAudioDevice] = useState("");
  const [cameraSourceMode, setCameraSourceMode] = useState("phone");
  const [_showReplayEditor, setShowReplayEditor] = useState(true);
  const [compositionMode, setCompositionMode] = useState("single");
  const [secondaryPreview, setSecondaryPreview] = useState(null);
  const [programComposition, setProgramComposition] = useState({
    mode: "single",
    primary: null,
    secondary: null
  });
  // The canvas capture runs in a single requestAnimationFrame callback for
  // the entire broadcast. Read the latest React state, never a stale closure.
  const programSourcesRef = useRef(null);
  const programAudioStateRef = useRef(null);
  programAudioStateRef.current = {
    soundboardStream,
    directorStream,
    screenStream,
    wirelessCameras,
    remoteStreams,
    cameraAudio,
    masterAudioSource,
    primarySlot: programComposition.primary,
    liveGuestSlots: programCameraSlots(programComposition, standby),
    privateTalk: Boolean(privateGuest),
    socialReturn,
    screenOnAir: !standby && [programComposition.primary, programComposition.secondary].includes(SCREEN_SOURCE),
    standby
  };
  programSourcesRef.current = {
    directorStream,
    screenStream,
    demoStills,
    wirelessCameras,
    remoteStreams,
    programComposition,
    programTransition,
    cameras
  };
  const [draggingCamera, setDraggingCamera] = useState(null);
  const [expandedMonitor, setExpandedMonitor] = useState(null);
  const [showMultiMonitor, setShowMultiMonitor] = useState(false);
  const popoutWorkspace = usePopoutWorkspace();
  const [_localClip, setLocalClip] = useState(null);
  const localClipUrl = useRef(null);
  const [instantReplayMode, setInstantReplayMode] = useState("live");
  const [instantReplayUrl, setInstantReplayUrl] = useState(null);
  const instantReplayUrlRef = useRef(null);
  instantReplayUrlRef.current = instantReplayUrl;
  const [instantReplaySeconds, setInstantReplaySeconds] = useState(10);
  const [instantReplayRate, setInstantReplayRate] = useState(1);
  const [instantReplayStatus, setInstantReplayStatus] = useState("BUFFER WAITING");
  const replayRecorderRef = useRef(null);
  const replayChunksRef = useRef([]);
  const instantReplayVideoRef = useRef(null);

  const queryParams = new URLSearchParams(window.location.search);
  const roomCode = queryParams.get("room") || "SP-4827";
  const cameraNetworkId = queryParams.get("network") || "";
  const cameraJoinToken = queryParams.get("join") || "";
  const [network, setNetwork] = useState(() => (
    cameraNetworkId
      ? {
          id: cameraNetworkId,
          name: "Urban Director Studio Network",
          joinToken: cameraJoinToken
        }
      : null
  ));
  const networkId = network?.id || cameraNetworkId;
  const directorSignalTicket = network?.signalTicket || "";

  function collapseProductionTools() {
    setMobilePanels(current => Object.fromEntries(Object.keys(current).map(key => [key, false])));
    window.dispatchEvent(new CustomEvent('scenepilot:collapse-tools'));
  }
  useEffect(() => {
    const media = window.matchMedia('(max-width: 760px)');
    const foldOnMobile = event => { if (event.matches) collapseProductionTools(); };
    media.addEventListener('change', foldOnMobile);
    return () => media.removeEventListener('change', foldOnMobile);
  }, []);

  function toggleMobilePanel(panel) {
    setMobilePanels(current => ({ ...current, [panel]: !current[panel] }));
  }

  useEffect(() => {
    const reducedMotion =
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
    const timer = window.setTimeout(
      () => setShowSplash(false),
      reducedMotion ? 650 : 1650
    );
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    document.body.classList.toggle(
      "scenepilot-viewfinder-clean",
      Boolean(showCamera && operatorControlsCollapsed)
    );

    return () => {
      document.body.classList.remove("scenepilot-viewfinder-clean");
    };
  }, [showCamera, operatorControlsCollapsed]);

  useEffect(() => {
    if (!expandedMonitor) return;

    const handleKeyDown = event => {
      if (event.key === "Escape") setExpandedMonitor(null);
    };

    document.body.classList.add("scenepilot-monitor-expanded");
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      document.body.classList.remove("scenepilot-monitor-expanded");
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [expandedMonitor]);

  useEffect(() => {
    const handleOperatorAlert = event => {
      const detail = event.detail || {};
      if (detail.active === false) {
        setOperatorCommsAlert(current =>
          current?.type === detail.type ? null : current
        );
        return;
      }

      setOperatorCommsAlert({
        type: detail.type === "ptt" ? "ptt" : "message",
        label: detail.label || (detail.type === "ptt" ? "DIRECTOR CALLING" : "NEW MESSAGE")
      });
    };

    window.addEventListener("scenepilot:operator-alert", handleOperatorAlert);
    return () => {
      window.removeEventListener("scenepilot:operator-alert", handleOperatorAlert);
    };
  }, []);

  useEffect(() => {
    const handleSecondaryAlert = event => {
      const detail = event.detail || {};
      if (detail.active === false) {
        setSecondaryToolAlert(null);
        return;
      }
      setSecondaryToolAlert({
        type: detail.type || "comms",
        label: detail.label || "CREW ALERT"
      });
    };

    window.addEventListener("scenepilot:secondary-tool-alert", handleSecondaryAlert);
    return () => {
      window.removeEventListener("scenepilot:secondary-tool-alert", handleSecondaryAlert);
    };
  }, []);

  useEffect(() => {
    const handleGraphicsState = event => {
      if (!event?.detail) return;
      const state = event.detail;
      graphicsStateRef.current = state;
      graphicsAssetsRef.current.logo = updateGraphicAsset(
        graphicsAssetsRef.current.logo, state.logoImage, state.logoMediaType
      );
      graphicsAssetsRef.current.topic = updateGraphicAsset(
        graphicsAssetsRef.current.topic, state.topicImage
      );
    };
    window.addEventListener("scenepilot:graphics-state", handleGraphicsState);
    return () => {
      window.removeEventListener("scenepilot:graphics-state", handleGraphicsState);
      disposeGraphicAsset(graphicsAssetsRef.current.logo);
      disposeGraphicAsset(graphicsAssetsRef.current.topic);
    };
  }, []);

  useEffect(() => () => {
    directorStreamRef.current?.getTracks?.().forEach(track => track.stop());
    directorStreamRef.current = null;
    screenStreamRef.current?.getTracks?.().forEach(track => track.stop());
    screenStreamRef.current = null;
    Object.values(demoUrlsRef.current).forEach(url => URL.revokeObjectURL(url));
    demoUrlsRef.current = {};
  }, []);

  useEffect(() => {
    if (!showCamera) return;

    let appStateListener = null;
    let resumeTimer = null;

    const keepAwake = async () => {
      if (!stream || document.visibilityState !== "visible") return;
      try {
        if ("wakeLock" in navigator && !wakeLock.current) {
          wakeLock.current = await navigator.wakeLock.request("screen");
          wakeLock.current?.addEventListener?.("release", () => {
            wakeLock.current = null;
          }, { once: true });
        }
      } catch (error) {
        console.warn("Urban Director Studio camera wake lock unavailable", error);
      }
    };

    const resumeCameraSession = async () => {
      if (!stream) return;

      await keepAwake();

      const videoTrack = stream.getVideoTracks?.()[0];
      if (!videoTrack || videoTrack.readyState === "ended") {
        setCameraInterrupted(true);
        setCameraResumeStatus("CAMERA WAS PAUSED BY THE DEVICE — TAP RECONNECT");
        setSignalStatus("CAMERA PAUSED");
        return;
      }

      socket.setNetwork(networkId, cameraJoinToken, cameraSignalTicket);
      socket.setRoom(roomCode);
      socket.connect();

      setCameraInterrupted(false);
      setCameraResumeStatus("CAMERA SESSION RESUMED");
      clearTimeout(resumeTimer);
      resumeTimer = window.setTimeout(() => setCameraResumeStatus(""), 2600);
    };

    const markInterrupted = () => {
      if (!stream) return;
      setCameraInterrupted(true);
      setCameraResumeStatus("CAMERA TRANSMISSION PAUSED WHILE APP WAS IN BACKGROUND");
    };

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        resumeCameraSession();
      } else {
        markInterrupted();
      }
    };

    if (stream) keepAwake();
    document.addEventListener("visibilitychange", handleVisibility);

    if (Capacitor.isNativePlatform()) {
      CapacitorApp.addListener("appStateChange", ({ isActive }) => {
        if (isActive) {
          resumeCameraSession();
        } else {
          markInterrupted();
        }
      }).then(listener => {
        appStateListener = listener;
      }).catch(error => {
        console.warn("Urban Director Studio native app-state listener unavailable", error);
      });
    }

    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      appStateListener?.remove?.();
      clearTimeout(resumeTimer);
    };
  }, [showCamera, stream, networkId, cameraJoinToken, cameraSignalTicket, roomCode]);

  useEffect(() => {
    if (showCamera) return;

    let cancelled = false;

    // A fresh Director page is a fresh production session.
    // Do not carry camera labels or main-camera choices across sessions.
    queueMicrotask(() => {
      if (cancelled) return;
      setCameraNames({});
      setDraftCameraNames({});
      setMainCamera(null);
      setPreview(null);
      setProgram(null);
      setProgramComposition({ mode: "single", primary: null, secondary: null });
      setCompositionMode("single");
      setSecondaryPreview(null);
      setPreviewDirty(false);
    });

    try {
      window.localStorage.removeItem(`scenepilot:cameraNames:${roomCode}`);
      window.localStorage.removeItem(`scenepilot:mainCamera:${roomCode}`);
    } catch {
      // Clear only legacy pre-tenant keys left by older builds.
    }

    return () => {
      cancelled = true;
    };
  }, [showCamera, roomCode]);

  useEffect(() => {
    if (showCamera) return;

    let cancelled = false;

    apiFetch("/api/network", {
      credentials: "include",
      headers: { Accept: "application/json" }
    })
      .then(async response => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(data.error || "Unable to load Urban Director Studio network.");
        }
        return data;
      })
      .then(data => {
        if (!cancelled) {
          setNetwork(data.network || null);
        }
      })
      .catch(error => {
        console.error("Urban Director Studio network load failed", error);
        if (!cancelled) {
          setSignalStatus("NETWORK ACCESS ERROR");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [showCamera]);

  const requestCameraInvite = useCallback(async (force = false) => {
    if (
      !force &&
      cameraInvite?.token &&
      cameraInvite?.room === roomCode &&
      Number(cameraInvite.expiresAt || 0) > Date.now() + 60 * 1000
    ) {
      return cameraInvite;
    }

    setCameraInviteStatus("CREATING SECURE CAMERA INVITE...");

    const response = await apiFetch("/api/camera/invite", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({ room: roomCode })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.invite?.token) {
      throw new Error(
        data.error || "Could not create a secure camera invitation."
      );
    }

    const invite = data.invite;
    setNetwork(current => {
      if (current?.id) return current;
      return {
        id: invite.networkId,
        name: invite.networkName || "Urban Director Studio Network",
        joinToken: "",
        signalTicket: ""
      };
    });
    setCameraInvite(invite);
    setCameraInviteStatus("");
    return invite;
  }, [cameraInvite, roomCode]);

  function cameraInviteQuery(invite = cameraInvite) {
    const inviteNetworkId = invite?.networkId || network?.id;
    return (
      inviteNetworkId &&
      invite?.token
        ? new URLSearchParams({
            camera: "1",
            network: inviteNetworkId,
            room: invite.room || roomCode,
            join: invite.token
          }).toString()
        : ""
    );
  }

  function cameraInviteUrl(invite = cameraInvite, handoff = true) {
    const query = cameraInviteQuery(invite);
    if (!query) return "";
    return handoff
      ? `${publicOrigin()}/camera-open?${query}`
      : `${publicOrigin()}/app?${query}`;
  }

  const cameraJoinQuery = cameraInviteQuery();
  const joinUrl = cameraJoinQuery
    ? `${publicOrigin()}/app?${cameraJoinQuery}`
    : "";

  useEffect(() => {
    if (!cameraShareMenuOpen && !showJoin) return;

    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      requestCameraInvite().catch(error => {
        if (!cancelled) setCameraInviteStatus(error.message);
      });
    });

    return () => {
      cancelled = true;
    };
  }, [cameraShareMenuOpen, showJoin, requestCameraInvite]);

  async function shareCameraInvite(method) {
    try {
      const invite = await requestCameraInvite();
      // Go straight to browser camera mode. Optional installed-app handoff must never block a QR invite.
      const url = cameraInviteUrl(invite, false);
      const title = "Urban Director Studio Camera Invite";
      const message =
        `Join ${network?.name || "this production"} as a camera for room ${invite.room || roomCode}. This secure invite expires automatically.`;

      if (method === "copy") {
        await navigator.clipboard.writeText(url);
        setCameraInviteStatus("CAMERA LINK COPIED");
        return;
      }

      if (method === "email") {
        window.location.href =
          `mailto:?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(`${message}\n\n${url}`)}`;
        return;
      }

      if (method === "text") {
        window.location.href =
          `sms:?&body=${encodeURIComponent(`${message} ${url}`)}`;
        return;
      }

      if (method === "share" && navigator.share) {
        await navigator.share({
          title,
          text: message,
          url
        });
        return;
      }

      await navigator.clipboard.writeText(url);
      setCameraInviteStatus("CAMERA LINK COPIED — SHARE IT WITH YOUR CAMERA OPERATOR");
    } catch (error) {
      if (error?.name !== "AbortError") {
        setCameraInviteStatus(
          error?.message || "Camera invitation could not be shared."
        );
      }
    }
  }

  const refreshVideoInputs = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices?.enumerateDevices?.();
      const cameras = (devices || []).filter(device => device.kind === "videoinput");
      const microphones = (devices || []).filter(device => device.kind === "audioinput");
      setVideoInputs(cameras);
      setAudioInputs(microphones);

      if (
        selectedAudioDevice &&
        !microphones.some(device => device.deviceId === selectedAudioDevice)
      ) {
        setSelectedAudioDevice("");
      }
    } catch (error) {
      console.warn("Urban Director Studio camera/audio source discovery unavailable", error);
    }
  }, [selectedAudioDevice]);


  useEffect(() => {
    if (!showCamera || !stream || !cameraRegistered || !telemetryAllowed) return;

    let cancelled = false;
    let battery = null;
    let batteryCleanup = null;
    let interval = null;

    const connection =
      navigator.connection ||
      navigator.mozConnection ||
      navigator.webkitConnection;

    const nativeBatteryReader = Capacitor.isNativePlatform()
      ? () => Device.getBatteryInfo()
      : null;

    const batterySupported = Boolean(navigator.getBattery || nativeBatteryReader);
    const networkSupported = Boolean(connection);

    const getNetworkQuality = () => {
      if (!connection) return null;

      const downlink = Number(connection.downlink);
      const rtt = Number(connection.rtt);
      const effectiveType = String(connection.effectiveType || "");

      let bars = null;
      if (Number.isFinite(downlink) || Number.isFinite(rtt)) {
        if ((Number.isFinite(downlink) && downlink >= 10) && (!Number.isFinite(rtt) || rtt <= 80)) bars = 4;
        else if ((Number.isFinite(downlink) && downlink >= 3) && (!Number.isFinite(rtt) || rtt <= 180)) bars = 3;
        else if ((Number.isFinite(downlink) && downlink >= 1) && (!Number.isFinite(rtt) || rtt <= 350)) bars = 2;
        else bars = 1;
      }

      return {
        bars,
        downlink: Number.isFinite(downlink) ? downlink : null,
        rtt: Number.isFinite(rtt) ? rtt : null,
        effectiveType: effectiveType || null
      };
    };

    const emitTelemetry = (batteryPercent, chargingValue) => {
      if (cancelled) return;
      const network = getNetworkQuality();

      const nextTelemetry = {
        battery: batteryPercent,
        charging: chargingValue,
        network,
        batterySupported,
        networkSupported,
        status: "SHARING"
      };

      setCameraTelemetry(nextTelemetry);

      socket.emit("camera:telemetry", {
        room: roomCode,
        battery: batteryPercent,
        charging: chargingValue,
        network,
        telemetryConsent: true,
        support: {
          battery: batterySupported,
          network: networkSupported
        }
      });
    };

    const sendTelemetry = async () => {
      if (battery && Number.isFinite(battery.level)) {
        emitTelemetry(
          batteryPercentage(battery.level),
          Boolean(battery.charging)
        );
        return;
      }

      if (nativeBatteryReader) {
        try {
          const info = await nativeBatteryReader();
          emitTelemetry(
            batteryPercentage(info?.batteryLevel),
            typeof info?.isCharging === "boolean" ? info.isCharging : null
          );
          return;
        } catch (error) {
          console.warn("Urban Director Studio native battery telemetry unavailable", error);
        }
      }

      emitTelemetry(null, null);
    };

    if (navigator.getBattery) {
      navigator.getBattery()
        .then(value => {
          if (cancelled) return;
          battery = value;
          sendTelemetry();

          const handleBattery = () => sendTelemetry();
          battery.addEventListener?.("levelchange", handleBattery);
          battery.addEventListener?.("chargingchange", handleBattery);
          batteryCleanup = () => {
            battery.removeEventListener?.("levelchange", handleBattery);
            battery.removeEventListener?.("chargingchange", handleBattery);
          };
        })
        .catch(() => {
          setCameraTelemetry(current => ({
            ...current,
            battery: null,
            batterySupported: Boolean(nativeBatteryReader),
            status: "SHARING"
          }));
          sendTelemetry();
        });
    } else {
      sendTelemetry();
    }

    connection?.addEventListener?.("change", sendTelemetry);
    interval = window.setInterval(sendTelemetry, 15000);

    return () => {
      cancelled = true;
      if (interval) window.clearInterval(interval);
      connection?.removeEventListener?.("change", sendTelemetry);
      batteryCleanup?.();
    };
  }, [showCamera, stream, roomCode, telemetryAllowed, cameraRegistered]);

  useEffect(() => {
    if (!showCamera || !navigator.mediaDevices) return;

    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void refreshVideoInputs();
    });

    const handleDeviceChange = () => void refreshVideoInputs();
    navigator.mediaDevices.addEventListener?.("devicechange", handleDeviceChange);

    return () => {
      cancelled = true;
      navigator.mediaDevices.removeEventListener?.("devicechange", handleDeviceChange);
    };
  }, [showCamera, refreshVideoInputs]);

   useEffect(() => {
    if (showCamera || !networkId) return;

    let disposed = false;
    const peerStartupGeneration = {};

    const queueIce = (peerId, candidate) => {
      if (!candidate) return;
      if (!pendingIce.current[peerId]) {
        pendingIce.current[peerId] = [];
      }
      pendingIce.current[peerId].push(candidate);
    };

    const flushIce = async peerId => {
      const peer = peers.current[peerId];
      if (!peer?.remoteDescription) return;

      const queued = pendingIce.current[peerId] || [];
      delete pendingIce.current[peerId];

      for (const candidate of queued) {
        try {
          await peer.addIceCandidate(candidate);
        } catch (error) {
          console.error("Director queued ICE error", error);
        }
      }
    };

    const schedulePeerRestart = (camera, delay = 3500) => {
      if (!camera?.socketId) return;
      clearTimeout(reconnectTimers.current[camera.socketId]);
      reconnectTimers.current[camera.socketId] = window.setTimeout(() => {
        const stillConnected = wirelessCamerasRef.current.some(item => item.socketId === camera.socketId);
        if (stillConnected) startPeer(camera, true);
      }, delay);
    };

    const startPeer = async (camera, iceRestart = false) => {
      if (!camera?.socketId || disposed) return;
      // Focus/heartbeat room snapshots must not tear down working or pending media.
      if (!iceRestart && ["new", "connecting", "connected"].includes(peers.current[camera.socketId]?.connectionState)) return;
      const cameraId = camera.socketId;
      const generation = (peerStartupGeneration[cameraId] || 0) + 1;
      peerStartupGeneration[cameraId] = generation;
      let iceServers;
      try {
        requireWebRTC();
        iceServers = await getDirectorIceServers({ network: networkId, room: roomCode, force: iceRestart });
      } catch (error) {
        setSignalStatus("CAMERA VIDEO UNAVAILABLE");
        setCameraLinkError(error.message);
        console.error("Director camera connection failed", error);
        return;
      }

      // An ICE lookup can take several seconds; discard stale negotiations
      // when a rejoin/retry supersedes them or the room is unmounted.
      if (disposed || peerStartupGeneration[cameraId] !== generation) return;
      peers.current[cameraId]?.close();

      let peer;
      try {
        peer = createPeerConnection({
          iceServers,
          onIceCandidate: candidate => {
            socket.emit("webrtc:ice", {
              target: camera.socketId,
              candidate
            });
          },

          onTrack: incomingStream => {
            setRemoteStreams(prev => ({
              ...prev,
              [camera.socketId]: incomingStream
            }));

            // Connecting media only populates Multiview. Routing requires an operator action.
            setSignalStatus("VIDEO CONNECTED");
          },

          onConnectionState: state => {
            if (state === "connecting") {
              setSignalStatus("WEBRTC CONNECTING");
            } else if (state === "connected") {
              setSignalStatus("PEER CONNECTED");
            } else if (state === "failed") {
              setSignalStatus("WEBRTC FAILED / RETRYING");
              schedulePeerRestart(camera, 2000);
            } else if (state === "disconnected") {
              setSignalStatus("WEBRTC DISCONNECTED / RETRYING");
              schedulePeerRestart(camera, 4000);
            }
          }
        });

        peers.current[camera.socketId] = peer;

        peer.addTransceiver("video", {
          direction: "recvonly"
        });

        peer.addTransceiver("audio", {
          direction: "recvonly"
        });

        const offer = await peer.createOffer(
          iceRestart ? { iceRestart: true } : undefined
        );

        await peer.setLocalDescription(offer);

        socket.emit("webrtc:offer", {
          target: camera.socketId,
          offer: peer.localDescription
        });

        setSignalStatus("OFFER SENT");
      } catch (error) {
        peer?.close();
        console.error("Director offer error", error);
        setSignalStatus("OFFER FAILED");
        setCameraLinkError(`Camera video connection failed: ${error.message}`);
      }
    };

    const handleRoomCameras = list => {
      setWirelessCameras(list);
      setSignalStatus(list.length ? "CAMERA FOUND" : "WAITING FOR CAMERA");

      list.forEach(camera => {
        startPeer(camera);
      });
    };

    const handleCameraJoined = camera => {
      setWirelessCameras(prev => {
        const rest = prev.filter(c => c.socketId !== camera.socketId);
        return [...rest, camera];
      });

      setSignalStatus("CAMERA JOINED");
      startPeer(camera);
    };

    const handleAnswer = async ({ from, answer }) => {
      const peer = peers.current[from];
      if (!peer) return;

      try {
        await peer.setRemoteDescription(answer);
        await flushIce(from);
        setCameraLinkError("");
        setSignalStatus("ANSWER RECEIVED");
      } catch (error) {
        console.error("Director answer error", error);
        setSignalStatus("ANSWER FAILED");
      }
    };

    const handleIce = async ({ from, candidate }) => {
      if (!candidate) return;

      const peer = peers.current[from];

      if (!peer || !peer.remoteDescription) {
        queueIce(from, candidate);
        return;
      }

      try {
        await peer.addIceCandidate(candidate);
      } catch (error) {
        console.error("Director ICE error", error);
      }
    };

    const handleCameraReofferRequested = ({ socketId }) => {
      const camera = wirelessCamerasRef.current.find(item => item.socketId === socketId);
      if (camera) void startPeer(camera, true);
    };

    const handleCameraTelemetry = payload => {
      if (!payload?.socketId) return;
      setWirelessCameras(prev =>
        prev.map(camera =>
          camera.socketId === payload.socketId
            ? {
                ...camera,
                battery: Number.isFinite(payload.battery) ? payload.battery : null,
                charging: payload.charging ?? null,
                network: payload.network
                  ? {
                      ...(camera.network || {}),
                      ...payload.network,
                      source: payload.network.source || camera.network?.source || "device"
                    }
                  : camera.network || null,
                telemetryConsent: payload.telemetryConsent !== false,
                telemetrySupport: {
                  ...(camera.telemetrySupport || {}),
                  ...(payload.support || {})
                }
              }
            : camera
        )
      );
    };

    const handleCameraLeft = ({ socketId }) => {
      const slot = wirelessCamerasRef.current.find(camera => camera.socketId === socketId)?.slotId;
      if (slot) {
        // A new device reusing this number must not appear on air without TAKE.
        setProgramComposition(current => withoutCameraSource(current, slot));
        setProgram(current => current === slot ? null : current);
        setPreview(current => current === slot ? null : current);
        setSecondaryPreview(current => current === slot ? null : current);
        setMainCamera(current => current === slot ? null : current);
      }
      peerStartupGeneration[socketId] = (peerStartupGeneration[socketId] || 0) + 1;
      peers.current[socketId]?.close();
      delete peers.current[socketId];
      delete pendingIce.current[socketId];
      clearTimeout(reconnectTimers.current[socketId]);
      delete reconnectTimers.current[socketId];

      setWirelessCameras(prev =>
        prev.filter(c => c.socketId !== socketId)
      );

      setRemoteStreams(prev => {
        const next = { ...prev };
        delete next[socketId];
        return next;
      });

      setSignalStatus("CAMERA LEFT");
    };

    const handleConnect = () => {
      setSignalStatus("SIGNAL CONNECTED");
      socket.emit("director:join", {
        room: roomCode
      });
    };

    const handleDisconnect = () => {
      setSignalStatus("SIGNAL DISCONNECTED");
    };

    const handleDirectorGranted = () => {
      setDirectorLockMessage("");
      setSignalStatus("DIRECTOR ACTIVE");
      socket.emit("program:update", { room: roomCode, liveSlots: programCameraSlots(programSourcesRef.current?.programComposition, programAudioStateRef.current?.standby) });
    };

    const handleDirectorDenied = payload => {
      setDirectorLockMessage(
        payload?.message ||
        "This production already has an active Director."
      );
      setSignalStatus("DIRECTOR LOCKED");
    };

    const handleDirectorAvailable = () => {
      setDirectorLockMessage("");
      socket.emit("director:join", {
        room: roomCode
      });
    };

    socket.on("connect", handleConnect);
    socket.on("disconnect", handleDisconnect);
    const handleAudienceMessage=m=>setAudienceMessages(old=>[...old,m].slice(-100));
    socket.on("audience:message",handleAudienceMessage);
    socket.on("audience:history",setAudienceMessages);
    socket.on("guest:list", setGuests);
    const handleGuestError = data => setGuestError(data.message || "Guest action failed");
    socket.on("guest:error", handleGuestError);
    socket.on("room:cameras", handleRoomCameras);
    socket.on("camera:joined", handleCameraJoined);
    socket.on("camera:reoffer-requested", handleCameraReofferRequested);
    socket.on("webrtc:answer", handleAnswer);
    socket.on("webrtc:ice", handleIce);
    socket.on("camera:left", handleCameraLeft);
    socket.on("camera:telemetry", handleCameraTelemetry);
    socket.on("director:granted", handleDirectorGranted);
    socket.on("director:denied", handleDirectorDenied);
    socket.on("director:available", handleDirectorAvailable);

    socket.setNetwork(networkId, null, directorSignalTicket);
    socket.setRoom(roomCode);
    socket.connect();

    return () => {
      disposed = true;
      socket.off("connect", handleConnect);
      socket.off("disconnect", handleDisconnect);
      socket.off("audience:message",handleAudienceMessage);
      socket.off("audience:history",setAudienceMessages);
      socket.off("guest:list", setGuests);
      socket.off("guest:error", handleGuestError);
      socket.off("room:cameras", handleRoomCameras);
      socket.off("camera:joined", handleCameraJoined);
      socket.off("camera:reoffer-requested", handleCameraReofferRequested);
      socket.off("webrtc:answer", handleAnswer);
      socket.off("webrtc:ice", handleIce);
      socket.off("camera:left", handleCameraLeft);
      socket.off("camera:telemetry", handleCameraTelemetry);
      socket.off("director:granted", handleDirectorGranted);
      socket.off("director:denied", handleDirectorDenied);
      socket.off("director:available", handleDirectorAvailable);

      Object.values(peers.current).forEach(peer => peer.close());
      peers.current = {};
      pendingIce.current = {};
      Object.values(reconnectTimers.current).forEach(window.clearTimeout);
      reconnectTimers.current = {};

      socket.disconnect();
    };
  }, [showCamera, roomCode, networkId, directorSignalTicket]);

  useEffect(() => {
    wirelessCamerasRef.current = wirelessCameras;
  }, [wirelessCameras]);

  useEffect(() => {
    if (showCamera) return;

    let cancelled = false;

    const updateLinkHealth = async () => {
      const updates = {};

      for (const camera of wirelessCamerasRef.current) {
        const peer = peers.current[camera.socketId];
        if (!peer?.getStats || peer.connectionState === "closed") continue;

        try {
          const report = await peer.getStats();
          let inbound = null;
          let selectedPair = null;

          report.forEach(stat => {
            if (
              stat.type === "inbound-rtp" &&
              stat.kind === "video" &&
              !stat.isRemote
            ) {
              inbound = stat;
            }

            if (
              stat.type === "candidate-pair" &&
              stat.state === "succeeded" &&
              (stat.selected || stat.nominated)
            ) {
              selectedPair = stat;
            }
          });

          const packetsReceived = Number(inbound?.packetsReceived || 0);
          const packetsLost = Math.max(0, Number(inbound?.packetsLost || 0));
          const totalPackets = packetsReceived + packetsLost;
          const lossPct = totalPackets > 0 ? (packetsLost / totalPackets) * 100 : 0;
          const jitterMs = Number.isFinite(Number(inbound?.jitter))
            ? Number(inbound.jitter) * 1000
            : null;
          const rttMs = Number.isFinite(Number(selectedPair?.currentRoundTripTime))
            ? Number(selectedPair.currentRoundTripTime) * 1000
            : null;

          let bars = 4;
          if (
            (Number.isFinite(rttMs) && rttMs > 450) ||
            lossPct >= 8 ||
            (Number.isFinite(jitterMs) && jitterMs > 80)
          ) {
            bars = 1;
          } else if (
            (Number.isFinite(rttMs) && rttMs > 250) ||
            lossPct >= 4 ||
            (Number.isFinite(jitterMs) && jitterMs > 50)
          ) {
            bars = 2;
          } else if (
            (Number.isFinite(rttMs) && rttMs > 120) ||
            lossPct >= 1.5 ||
            (Number.isFinite(jitterMs) && jitterMs > 30)
          ) {
            bars = 3;
          }

          updates[camera.socketId] = {
            bars,
            rtt: Number.isFinite(rttMs) ? Math.round(rttMs) : null,
            jitter: Number.isFinite(jitterMs) ? Math.round(jitterMs) : null,
            lossPct: Number(lossPct.toFixed(1)),
            source: "webrtc"
          };
        } catch (error) {
          console.warn("Urban Director Studio link stats unavailable", camera.socketId, error);
        }
      }

      if (cancelled || !Object.keys(updates).length) return;

      directorLinkStatsRef.current = {
        ...directorLinkStatsRef.current,
        ...updates
      };

      setWirelessCameras(prev =>
        prev.map(camera => {
          const link = updates[camera.socketId];
          if (!link) return camera;
          return {
            ...camera,
            network: {
              ...(camera.network || {}),
              ...link
            },
            telemetrySupport: {
              ...(camera.telemetrySupport || {}),
              network: true
            }
          };
        })
      );
    };

    updateLinkHealth();
    const timer = window.setInterval(updateLinkHealth, 5000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [showCamera]);

  useEffect(() => {
    if (cameraVideo.current && stream) {
      cameraVideo.current.srcObject = stream;
    }
  }, [stream, showCamera]);

  useEffect(() => {
    return () => {
      if (localClipUrl.current) {
        URL.revokeObjectURL(localClipUrl.current);
      }
      if (instantReplayUrlRef.current) {
        URL.revokeObjectURL(instantReplayUrlRef.current);
      }
      try {
        replayRecorderRef.current?.stop?.();
      } catch {}
      productionRecordersRef.current.forEach(recorder => {
        try {
          if (recorder?.state !== "inactive") recorder.stop();
        } catch {}
      });
      productionRecordersRef.current = [];
      stopProgramCompositor();
    };
  }, []); // Unmount only: changing replay clips must NOT kill a live Program stream.

  useEffect(() => {
    if (showCamera || !socket.connected) return;

    socket.emit("program:update", {
      room: roomCode,
      liveSlots: programCameraSlots(programComposition, standby)
    });
  }, [showCamera, roomCode, programComposition, standby]);

  useEffect(() => {
    if (showCamera) return;

    const primarySlot = programComposition.primary;
    const primaryCamera = wirelessCameras.find(camera => camera.slotId === primarySlot);
    const programStream =
      primarySlot === SCREEN_SOURCE ? screenStream :
      primarySlot === DIRECTOR_SOURCE ? directorStream :
      primaryCamera ? remoteStreams[primaryCamera.socketId] : null;

    if (!programStream || typeof MediaRecorder === "undefined") {
      queueMicrotask(() => setInstantReplayStatus("BUFFER WAITING"));
      return;
    }

    try {
      if (replayRecorderRef.current?.state !== "inactive") {
        replayRecorderRef.current?.stop?.();
      }
    } catch {}

    replayChunksRef.current = [];

    let mimeType = "";
    const candidates = [
      "video/webm;codecs=vp8,opus",
      "video/webm",
      "video/mp4"
    ];

    for (const candidate of candidates) {
      if (MediaRecorder.isTypeSupported?.(candidate)) {
        mimeType = candidate;
        break;
      }
    }

    let recorder;
    try {
      recorder = mimeType
        ? new MediaRecorder(programStream, { mimeType })
        : new MediaRecorder(programStream);
    } catch (error) {
      console.error("Urban Director Studio replay recorder unavailable", error);
      queueMicrotask(() => setInstantReplayStatus("REPLAY UNSUPPORTED"));
      return;
    }

    recorder.ondataavailable = event => {
      if (!event.data || !event.data.size) return;

      const now = Date.now();
      replayChunksRef.current.push({
        blob: event.data,
        time: now
      });

      const cutoff = now - 35000;
      replayChunksRef.current = replayChunksRef.current.filter(
        chunk => chunk.time >= cutoff
      );

      setInstantReplayStatus("BUFFERING 30S");
    };

    recorder.onerror = error => {
      console.error("Urban Director Studio instant replay recorder error", error);
      setInstantReplayStatus("REPLAY ERROR");
    };

    try {
      recorder.start(1000);
      replayRecorderRef.current = recorder;
      queueMicrotask(() => setInstantReplayStatus("BUFFERING 30S"));
    } catch (error) {
      console.error("Urban Director Studio instant replay start failed", error);
      queueMicrotask(() => setInstantReplayStatus("REPLAY ERROR"));
    }

    return () => {
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {}

      if (replayRecorderRef.current === recorder) {
        replayRecorderRef.current = null;
      }
    };
  }, [showCamera, programComposition.primary, wirelessCameras, remoteStreams, directorStream, screenStream]);



  function getVideoElementForStream(key, mediaStream) {
    if (!mediaStream) return null;
    let video = programVideoElementsRef.current[key];
    if (!video) {
      video = document.createElement("video");
      video.autoplay = true;
      video.playsInline = true;
      video.muted = true;
      programVideoElementsRef.current[key] = video;
    }
    if (video.srcObject !== mediaStream) {
      video.srcObject = mediaStream;
      video.play?.().catch(() => {});
    }
    return video;
  }

  function sourceVideoForSlot(slotId) {
    const live = programSourcesRef.current;
    if (slotId === DIRECTOR_SOURCE) {
      return getVideoElementForStream("director", live?.directorStream);
    }
    if (slotId === SCREEN_SOURCE) {
      return getVideoElementForStream("screen-share", live?.screenStream);
    }
    const camera = live?.wirelessCameras?.find(item => item.slotId === slotId);
    if (camera) return getVideoElementForStream(camera.socketId, live?.remoteStreams?.[camera.socketId]);
    return live?.demoStills?.[slotId]?.image || null;
  }

  function drawVideoCover(ctx, video, x, y, width, height) {
    const isImage = video?.tagName === "IMG";
    const sourceWidth = isImage ? video?.naturalWidth : video?.videoWidth;
    const sourceHeight = isImage ? video?.naturalHeight : video?.videoHeight;
    if (!video || (!isImage && video.readyState < 2) || !sourceWidth || !sourceHeight) {
      ctx.fillStyle = "#181a18";
      ctx.fillRect(x, y, width, height);
      return;
    }
    const scale = Math.max(width / sourceWidth, height / sourceHeight);
    const drawWidth = sourceWidth * scale;
    const drawHeight = sourceHeight * scale;
    const dx = x + (width - drawWidth) / 2;
    const dy = y + (height - drawHeight) / 2;
    ctx.drawImage(video, dx, dy, drawWidth, drawHeight);
  }

  function drawSourceLabel(ctx, label, x, y) {
    ctx.save();
    ctx.font = "700 18px Arial";
    ctx.textBaseline = "middle";
    const padX = 12;
    const metrics = ctx.measureText(label);
    const width = metrics.width + padX * 2;
    ctx.fillStyle = "rgba(0,0,0,.62)";
    ctx.fillRect(x, y - 18, width, 36);
    ctx.fillStyle = "#fff";
    ctx.fillText(label, x + padX, y);
    ctx.restore();
  }

  function drawProgramLayout(ctx, width, height) {
    const live = programSourcesRef.current;
    const mode = live?.programComposition?.mode || "single";
    const primary = live?.programComposition?.primary;
    const secondary = live?.programComposition?.secondary;

    if (mode === "split") {
      drawVideoCover(ctx, sourceVideoForSlot(primary), 0, 0, width / 2, height);
      drawVideoCover(ctx, sourceVideoForSlot(secondary), width / 2, 0, width / 2, height);
      drawSourceLabel(ctx, displayNameForCamera(primary), 18, height - 34);
      drawSourceLabel(ctx, displayNameForCamera(secondary), width / 2 + 18, height - 34);
      return;
    }

    if (mode === "pip") {
      drawVideoCover(ctx, sourceVideoForSlot(primary), 0, 0, width, height);
      const pipWidth = Math.round(width * 0.30);
      const pipHeight = Math.round(height * 0.30);
      const x = width - pipWidth - 28;
      const y = 28;
      ctx.fillStyle = "#000";
      ctx.fillRect(x - 4, y - 4, pipWidth + 8, pipHeight + 8);
      drawVideoCover(ctx, sourceVideoForSlot(secondary), x, y, pipWidth, pipHeight);
      drawSourceLabel(ctx, displayNameForCamera(secondary), x + 10, y + pipHeight - 24);
      return;
    }

    if (mode === "nine") {
      const mainWidth = Math.round(width * 0.66);
      drawVideoCover(ctx, sourceVideoForSlot(primary), 0, 0, mainWidth, height);
      drawSourceLabel(ctx, `MAIN • ${displayNameForCamera(primary)}`, 18, height - 34);

      const others = (live?.cameras || []).filter(camera => camera.id !== primary).slice(0, 8);
      const gridX = mainWidth;
      const gridWidth = width - mainWidth;
      const cellWidth = gridWidth / 2;
      const cellHeight = height / 4;
      others.forEach((camera, index) => {
        const col = index % 2;
        const row = Math.floor(index / 2);
        const x = gridX + col * cellWidth;
        const y = row * cellHeight;
        drawVideoCover(ctx, sourceVideoForSlot(camera.id), x, y, cellWidth, cellHeight);
        ctx.strokeStyle = "rgba(255,255,255,.18)";
        ctx.strokeRect(x, y, cellWidth, cellHeight);
      });
      return;
    }

    drawVideoCover(ctx, sourceVideoForSlot(primary), 0, 0, width, height);
  }

  function drawStandbyScreen(ctx, width, height) {
    const now = new Date();

    ctx.save();

    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, "#111814");
    gradient.addColorStop(.52, "#18251e");
    gradient.addColorStop(1, "#0b100d");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = "rgba(220,179,75,.10)";
    ctx.lineWidth = 1;
    for (let x = -height; x < width + height; x += 78) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x + height, height);
      ctx.stroke();
    }

    ctx.fillStyle = "#d9ad48";
    ctx.fillRect(width / 2 - 72, height / 2 - 112, 144, 4);

    ctx.textAlign = "center";
    ctx.fillStyle = "#f3efe6";
    ctx.font = "900 18px Arial";
    ctx.letterSpacing = "4px";
    ctx.fillText("URBAN DIRECTOR STUDIO", width / 2, height / 2 - 67);

    ctx.fillStyle = "#ffffff";
    ctx.font = "900 58px Arial";
    ctx.fillText("PLEASE STAND BY", width / 2, height / 2 + 4);

    ctx.fillStyle = "#c4c9c2";
    ctx.font = "500 22px Arial";
    ctx.fillText("Live production will resume shortly", width / 2, height / 2 + 50);

    ctx.fillStyle = "rgba(255,255,255,.62)";
    ctx.font = "700 15px Arial";
    ctx.fillText(
      now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      width / 2,
      height / 2 + 94
    );

    ctx.fillStyle = "#d9ad48";
    ctx.beginPath();
    ctx.arc(width / 2 - 74, height / 2 + 91, 5, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  function drawGraphicsOverlay(ctx, width, height) {
    const state = graphicsStateRef.current || {};
    const graphics = state.graphics || {};
    const now = new Date();

    ctx.save();

    if (graphics.live) {
      ctx.fillStyle = "#d62828";
      ctx.fillRect(34, 28, 96, 38);
      ctx.fillStyle = "#fff";
      ctx.font = "900 20px Arial";
      ctx.fillText("LIVE", 66, 53);
    }

    if (graphics.topic && state.topicImage) {
      const x = graphics.topicSide === "left" ? 64 : width - 64 - 358;
      const y = Math.round(height * .19);
      const w = 358;
      const h = 230;
      ctx.fillStyle = "rgba(8,8,8,.8)";
      ctx.fillRect(x, y, w, h);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x + 2, y + 2, w - 4, h - 4);
      ctx.clip();
      drawGraphicAsset(ctx, graphicsAssetsRef.current.topic, x + 2, y + 2, w - 4, h - 4, "cover");
      ctx.restore();
      ctx.strokeStyle = "rgba(255,255,255,.72)";
      ctx.lineWidth = 3;
      ctx.strokeRect(x, y, w, h);
    }

    if (graphics.logo) {
      const size = 94;
      const x = width - size - 42;
      const y = height - size - 120;
      const cx = x + size / 2;
      const cy = y + size / 2;
      ctx.save();
      ctx.fillStyle = "rgba(10,10,10,.78)";
      ctx.fillRect(x, y, size, size);
      const hasLogo = drawGraphicAsset(
        ctx, graphicsAssetsRef.current.logo, x + 7, y + 7, size - 14, size - 14
      );
      if (!hasLogo) {
        ctx.fillStyle = "#fff";
        ctx.font = "900 22px Arial";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(graphics.logoText || "SP", cx, cy);
      }
      ctx.restore();
      ctx.strokeStyle = "rgba(255,255,255,.28)";
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 1, y + 1, size - 2, size - 2);
    }

    if (graphics.countdown) {
      ctx.fillStyle = "rgba(0,0,0,.68)";
      ctx.fillRect(width - 320, 28, 286, 58);
      ctx.fillStyle = "#fff";
      ctx.font = "700 16px Arial";
      ctx.fillText(graphics.countdownLabel || "COMING UP", width - 300, 49);
      const total = Math.max(0, Number(state.remaining || 0));
      const mins = Math.floor(total / 60);
      const secs = total % 60;
      ctx.font = "900 24px Arial";
      ctx.fillText(`${String(mins).padStart(2,"0")}:${String(secs).padStart(2,"0")}`, width - 140, 64);
    }

    if (graphics.lowerThird) {
      const x = 42;
      const y = height - (graphics.ticker ? 150 : 104);
      const w = Math.min(width * .72, 850);
      ctx.fillStyle = "rgba(14,15,14,.88)";
      ctx.fillRect(x, y, w, 74);
      ctx.fillStyle = "#f0c24b";
      ctx.font = "900 16px Arial";
      ctx.fillText(graphics.headline || "COMING UP", x + 18, y + 25);
      ctx.fillStyle = "#fff";
      ctx.font = "700 22px Arial";
      ctx.fillText(graphics.subheadline || "Live coverage continues shortly", x + 18, y + 54);
    }

    if (graphics.ticker) {
      const y = height - 58;
      ctx.fillStyle = "rgba(10,10,10,.92)";
      ctx.fillRect(0, y, width, 58);
      ctx.fillStyle = "#d62828";
      ctx.fillRect(0, y, 112, 58);
      ctx.fillStyle = "#fff";
      ctx.font = "900 17px Arial";
      ctx.fillText("UPDATE", 22, y + 35);
      ctx.font = "700 18px Arial";
      const tickerText = String(graphics.tickerText || "");
      const clipX = 125;
      const clipWidth = width - 250;
      const tickerWidth = ctx.measureText(tickerText).width;
      const travel = clipWidth + tickerWidth + 24;
      const elapsed = (Date.now() / 35) % Math.max(1, travel);
      ctx.save();
      ctx.beginPath();
      ctx.rect(clipX, y, clipWidth, 58);
      ctx.clip();
      // Exactly one instance of the sentence traverses the live feed per pass.
      ctx.fillText(tickerText, clipX + clipWidth - elapsed, y + 35);
      ctx.restore();
      ctx.font = "700 16px Arial";
      ctx.fillText(now.toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"}), width - 110, y + 35);
    }

    ctx.restore();
  }

  function startProgramCompositor() {
    if (programCompositeStreamRef.current) {
      // A suspended Web Audio context may need an explicit user action to resume.
      if (programAudioMixerRef.current?.context?.state === "suspended") {
        void programAudioMixerRef.current.context.resume().catch(() => {
          setProgramAudioStatus("AUDIO BLOCKED — CHECK DEVICE PERMISSIONS");
        });
      }
      return programCompositeStreamRef.current;
    }

    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    programCanvasRef.current = canvas;
    const ctx = canvas.getContext("2d", { alpha: false });

    const lastFrame = document.createElement("canvas");
    lastFrame.width = canvas.width;
    lastFrame.height = canvas.height;
    programLastFrameRef.current = lastFrame;

    let lastTransitionKey = programSourcesRef.current?.programTransition?.key || 0;

    const render = () => {
      const width = canvas.width;
      const height = canvas.height;
      const transitionNow = programSourcesRef.current?.programTransition;

      if (transitionNow && transitionNow.key !== lastTransitionKey) {
        lastFrame.getContext("2d").drawImage(canvas, 0, 0);
        lastTransitionKey = transitionNow.key;
        programTransitionStateRef.current = {
          key: transitionNow.key,
          startedAt: performance.now(),
          duration: Number(transitionNow.duration || 0),
          type: transitionNow.type || "CUT"
        };
      }

      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, width, height);

      if (standbyRef.current) {
        drawStandbyScreen(ctx, width, height);
      } else {
        drawProgramLayout(ctx, width, height);
        drawGraphicsOverlay(ctx, width, height);
      }

      programCompositeAudioTracksRef.current.forEach(track => {
        track.enabled = !standbyRef.current;
      });

      const tx = programTransitionStateRef.current;
      const elapsed = performance.now() - Number(tx.startedAt || 0);
      const durationMs = Math.max(0, Number(tx.duration || 0));
      if (durationMs > 0 && elapsed < durationMs && tx.type !== "CUT") {
        const progress = Math.max(0, Math.min(1, elapsed / durationMs));
        ctx.save();
        if (tx.type === "DISSOLVE") {
          ctx.globalAlpha = 1 - progress;
          ctx.drawImage(lastFrame, 0, 0);
        } else if (tx.type === "FADE") {
          const fade = progress < .5 ? progress * 2 : (1 - progress) * 2;
          ctx.globalAlpha = Math.max(0, Math.min(1, fade));
          ctx.fillStyle = "#000";
          ctx.fillRect(0, 0, width, height);
        }
        ctx.restore();
      }

      programRenderFrameRef.current = requestAnimationFrame(render);
    };

    render();

    if (!canvas.captureStream) return null;
    const composite = canvas.captureStream(30);

    // The outgoing Web Audio destination is a SINGLE, STABLE audio track.
    // Unlike cloning the first camera's microphone, it can change inputs
    // while MediaRecorder / WebSocket streaming is already active.
    try {
      const mixer = createProgramAudioMixer(window.AudioContext || window.webkitAudioContext);
      if (mixer) {
        programAudioMixerRef.current = mixer;
        syncProgramAudioMixer(mixer, programAudioStateRef.current);
        mixer.outputTrack.enabled = !standbyRef.current;
        composite.addTrack(mixer.outputTrack);
        programCompositeAudioTracksRef.current = [mixer.outputTrack];
        setProgramAudioStatus("PROGRAM MIX CONNECTED");
        void mixer.context.resume().catch(() => {
          setProgramAudioStatus("AUDIO BLOCKED — TAP START AGAIN OR CHECK PERMISSIONS");
        });
      } else {
        programCompositeAudioTracksRef.current = [];
        setProgramAudioStatus("AUDIO OUTPUT NOT SUPPORTED ON THIS DEVICE");
      }
    } catch (error) {
      console.warn("Urban Director Studio Program audio mixer could not start", error);
      programCompositeAudioTracksRef.current = [];
      setProgramAudioStatus("AUDIO MIXER FAILED — PROGRAM MAY BE SILENT");
    }
    programCompositeStreamRef.current = composite;
    return composite;
  }

  function stopProgramCompositor() {
    if (programRenderFrameRef.current) {
      cancelAnimationFrame(programRenderFrameRef.current);
      programRenderFrameRef.current = 0;
    }
    programCompositeStreamRef.current?.getTracks?.().forEach(track => {
      if (track.kind === "video") track.stop?.();
    });
    programCompositeAudioTracksRef.current.forEach(track => {
      try { track.stop?.(); } catch {}
    });
    programCompositeAudioTracksRef.current = [];
    stopProgramAudioMixer(programAudioMixerRef.current);
    programAudioMixerRef.current = null;
    programCompositeStreamRef.current = null;
    programCanvasRef.current = null;
    programLastFrameRef.current = null;
  }

  // Synchronize routing whenever a source, fader, solo/mute, main picture,
  // master selection, or standby changes. Never replace the output track.
  useEffect(() => {
    if (programAudioMixerRef.current) {
      syncProgramAudioMixer(programAudioMixerRef.current, programAudioStateRef.current);
    }
  }, [directorStream, screenStream, wirelessCameras, remoteStreams, cameraAudio, masterAudioSource, programComposition, standby, soundboardStream, privateGuest, socialReturn]);

  function chooseRecordingMimeType() {
    if (typeof MediaRecorder === "undefined") return "";
    const candidates = [
      "video/mp4",
      "video/webm;codecs=vp9,opus",
      "video/webm;codecs=vp8,opus",
      "video/webm"
    ];
    return candidates.find(type => MediaRecorder.isTypeSupported?.(type)) || "";
  }

  function recordingExtension(mimeType = "") {
    return mimeType.includes("mp4") ? "mp4" : "webm";
  }

  function formatRecordingBytes(bytes = 0) {
    const value = Math.max(0, Number(bytes) || 0);
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(value ? 1 : 0)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function safeRecordingName(value = "camera") {
    return String(value)
      .trim()
      .replace(/[^a-z0-9-_]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() || "camera";
  }

  function currentProgramMediaStream() {
    const primarySlot = programComposition.primary;
    if (primarySlot === DIRECTOR_SOURCE) return directorStream || null;
    if (primarySlot === SCREEN_SOURCE) return screenStream || null;

    const camera = wirelessCameras.find(item => item.slotId === primarySlot);
    return camera ? remoteStreams[camera.socketId] || null : null;
  }

  function downloadRecordingBlob(blob, filename) {
    if (!blob?.size) return;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  function createProductionRecorder(stream, label, kind) {
    if (!stream || typeof MediaRecorder === "undefined") return null;

    const mimeType = chooseRecordingMimeType();
    let recorder;
    try {
      recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
    } catch (error) {
      console.error("Urban Director Studio production recorder unavailable", label, error);
      return null;
    }

    const chunks = [];
    const startedAt = new Date();
    recorder.ondataavailable = event => {
      if (!event.data?.size) return;
      chunks.push(event.data);

      const previousBytes = recordingBufferedBytesRef.current;
      recordingBufferedBytesRef.current += event.data.size;

      const now = Date.now();
      const crossedWarning =
        previousBytes < 256 * 1024 * 1024 &&
        recordingBufferedBytesRef.current >= 256 * 1024 * 1024;
      const crossedCritical =
        previousBytes < 512 * 1024 * 1024 &&
        recordingBufferedBytesRef.current >= 512 * 1024 * 1024;

      if (
        crossedWarning ||
        crossedCritical ||
        now - recordingBufferUiAtRef.current >= 3000
      ) {
        recordingBufferUiAtRef.current = now;
        setRecordBufferedBytes(recordingBufferedBytesRef.current);
      }
    };
    recorder.onerror = error => {
      console.error("Urban Director Studio production recording error", label, error);
      setRecordStatus("RECORDING ERROR");
    };
    recorder.onstop = () => {
      if (!chunks.length) return;
      const type = recorder.mimeType || mimeType || chunks[0]?.type || "video/webm";
      const blob = new Blob(chunks, { type });
      const timestamp = startedAt.toISOString().replace(/[:.]/g, "-");
      const ext = recordingExtension(type);
      const filename =
        `Urban-Director-${safeRecordingName(roomCode)}-${kind}-${safeRecordingName(label)}-${timestamp}.${ext}`;

      if (kind === "program") {
        if (isOwner) {
          downloadRecordingBlob(blob, filename);
          setPendingProgramMaster(current => {
            if (current?.url) URL.revokeObjectURL(current.url);
            return {
              blob,
              filename,
              url: URL.createObjectURL(blob),
              createdAt: Date.now(),
              size: blob.size,
              status: "owner"
            };
          });
          setRecordStatus("OWNER PROGRAM MASTER • DOWNLOADED + RETAINED");
          return;
        }

        // Customer recording is raw / ISO only; never retain a publishable Program.
        return;
      }

      downloadRecordingBlob(blob, filename);
    };

    recorder.start(1000);
    productionChunksRef.current.push(chunks);
    return recorder;
  }

  function startProductionRecording() {
    if (recording) return;

    recordingBufferedBytesRef.current = 0;
    recordingBufferUiAtRef.current = Date.now();
    setRecordBufferedBytes(0);

    if (typeof MediaRecorder === "undefined") {
      setRecordStatus("RECORDING UNSUPPORTED");
      return;
    }

    const recorders = [];
    const effectiveRecordMode = isOwner ? recordMode : "iso";

    if (effectiveRecordMode === "program" || effectiveRecordMode === "both") {
      const programStream = startProgramCompositor() || currentProgramMediaStream();
      const recorder = createProductionRecorder(programStream, "program-master", "program");
      if (recorder) recorders.push(recorder);
    }

    if (effectiveRecordMode === "iso" || effectiveRecordMode === "both") {
      wirelessCameras.forEach(camera => {
        const cameraStream = remoteStreams[camera.socketId];
        const label = `cam-${String(camera.slotId || "x").padStart(2, "0")}-${displayNameForCamera(camera.slotId)}`;
        const recorder = createProductionRecorder(cameraStream, label, "iso");
        if (recorder) recorders.push(recorder);
      });

      if (directorStream) {
        const recorder = createProductionRecorder(
          directorStream,
          "director-cam",
          "iso"
        );
        if (recorder) recorders.push(recorder);
      }
    }

    if (!recorders.length) {
      setRecordStatus("NO LIVE STREAMS TO RECORD");
      return;
    }

    productionRecordersRef.current = recorders;
    setRecording(true);
    setRecordStatus(
      effectiveRecordMode === "program"
        ? "OWNER PROGRAM RECORDING"
        : effectiveRecordMode === "iso"
          ? `RAW / ISO RECORDING • ${recorders.length} FILES`
          : `OWNER PROGRAM + ISO • ${recorders.length} RECORDERS`
    );
  }

  function stopProductionRecording() {
    productionRecordersRef.current.forEach(recorder => {
      try {
        if (recorder?.state !== "inactive") recorder.stop();
      } catch (error) {
        console.warn("Urban Director Studio recorder stop failed", error);
      }
    });

    productionRecordersRef.current = [];
    productionChunksRef.current = [];
    stopProgramCompositor();
    setRecording(false);
    recordingBufferedBytesRef.current = 0;
    recordingBufferUiAtRef.current = 0;
    window.setTimeout(() => setRecordBufferedBytes(0), 1200);
    setRecordStatus(
      isOwner && (recordMode === "program" || recordMode === "both")
        ? "OWNER RECORDING SAVED • NO CUSTOMER RESTRICTIONS"
        : "RAW / ISO FILES SAVED TO THIS DEVICE"
    );
  }

  function downloadPendingProgramMaster() {
    if (!isOwner || !pendingProgramMaster?.blob) return;
    downloadRecordingBlob(
      pendingProgramMaster.blob,
      pendingProgramMaster.filename || `Urban-Director-${safeRecordingName(roomCode)}-owner-program.mp4`
    );
    setRecordStatus("OWNER PROGRAM MASTER DOWNLOADED");
  }

  function deletePendingProgramMaster() {
    setPendingProgramMaster(current => {
      if (current?.url) URL.revokeObjectURL(current.url);
      return null;
    });
    setRecordStatus("PROGRAM MASTER DELETED");
  }

  async function publishPendingProgramMaster() {
    if (!isOwner) {
      setRecordStatus("DC LIVE PUBLISHING IS OWNER ONLY");
      return;
    }
    if (!pendingProgramMaster?.blob) {
      setRecordStatus("NO PROGRAM MASTER READY");
      return;
    }

    const DC_LIVE_API = "https://dc-live-api.ryanedavis.workers.dev";
    const blob = pendingProgramMaster.blob;
    const filename = pendingProgramMaster.filename || "Urban-Director-program.webm";
    const mimeType = blob.type || (filename.toLowerCase().endsWith(".mp4") ? "video/mp4" : "video/webm");
    const defaultTitle =
      `${network?.name || user?.displayName || "Urban Director Studio"} • ${new Date().toLocaleString([], {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit"
      })}`;

    setPendingProgramMaster(current =>
      current ? { ...current, status: "uploading" } : current
    );
    setRecordStatus("DC LIVE • PREPARING UPLOAD");

    try {
      const ticketResponse = await apiFetch("/api/dc-live/submission-ticket", {
        method: "POST",
        credentials: "include",
        headers: { Accept: "application/json" }
      });
      const ticketData = await ticketResponse.json().catch(() => ({}));
      if (!ticketResponse.ok || !ticketData.token) {
        throw new Error(ticketData.error || "Unable to authorize DC Live submission.");
      }

      const authHeaders = {
        Authorization: `Bearer ${ticketData.token}`
      };

      const submissionResponse = await fetch(`${DC_LIVE_API}/api/creator/submissions`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          title: defaultTitle,
          description: `Submitted from Urban Director Studio production room ${roomCode}.`,
          room: roomCode,
          filename,
          mimeType,
          requestedPriceCents: 0
        })
      });
      const submissionData = await submissionResponse.json().catch(() => ({}));
      if (!submissionResponse.ok || !submissionData.eventId) {
        throw new Error(submissionData.error || "DC Live could not create the review submission.");
      }

      const startResponse = await fetch(
        `${DC_LIVE_API}/api/creator/submissions/${encodeURIComponent(submissionData.eventId)}/upload/start`,
        {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ filename, mimeType })
        }
      );
      const startData = await startResponse.json().catch(() => ({}));
      if (!startResponse.ok || !startData.uploadId) {
        throw new Error(startData.error || "DC Live could not start the Program upload.");
      }

      const chunkSize = 8 * 1024 * 1024;
      const totalParts = Math.max(1, Math.ceil(blob.size / chunkSize));
      const parts = [];

      for (let index = 0; index < totalParts; index += 1) {
        const partNumber = index + 1;
        const start = index * chunkSize;
        const end = Math.min(blob.size, start + chunkSize);
        const chunk = blob.slice(start, end, mimeType);

        setRecordStatus(
          `DC LIVE UPLOAD • PART ${partNumber}/${totalParts} • ${Math.round((partNumber / totalParts) * 100)}%`
        );

        const partResponse = await fetch(
          `${DC_LIVE_API}/api/creator/submissions/${encodeURIComponent(submissionData.eventId)}/upload/part/${partNumber}?uploadId=${encodeURIComponent(startData.uploadId)}`,
          {
            method: "PUT",
            headers: {
              ...authHeaders,
              "Content-Type": "application/octet-stream"
            },
            body: chunk
          }
        );
        const partData = await partResponse.json().catch(() => ({}));
        if (!partResponse.ok || !partData.etag) {
          throw new Error(partData.error || `DC Live upload failed on part ${partNumber}.`);
        }

        parts.push({
          partNumber,
          etag: partData.etag
        });
      }

      const completeResponse = await fetch(
        `${DC_LIVE_API}/api/creator/submissions/${encodeURIComponent(submissionData.eventId)}/upload/complete`,
        {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            uploadId: startData.uploadId,
            parts
          })
        }
      );
      const completeData = await completeResponse.json().catch(() => ({}));
      if (!completeResponse.ok || !completeData.ok) {
        throw new Error(completeData.error || "DC Live could not finalize the Program upload.");
      }

      if (isOwner) {
        setPendingProgramMaster(current =>
          current ? { ...current, status: completeData.published ? "published" : "submitted", submissionId: submissionData.eventId } : current
        );
      } else {
        setPendingProgramMaster(current => {
          if (current?.url) URL.revokeObjectURL(current.url);
          return null;
        });
      }

      setRecordStatus(completeData.published ? "DC LIVE • PUBLISHED • READY TO WATCH" : "DC LIVE • UPLOADED • PENDING REVIEW");
    } catch (error) {
      console.error("Urban Director Studio DC Live submission failed", error);
      setPendingProgramMaster(current =>
        current ? { ...current, status: isOwner ? "owner" : "ready" } : current
      );
      setRecordStatus(
        `DC LIVE SUBMISSION FAILED • ${error instanceof Error ? error.message : "TRY AGAIN"}`
      );
    }
  }

  function toggleStandby() {
    const next = !standbyRef.current;
    standbyRef.current = next;
    setStandby(next);
  }

  function toggleProductionRecording() {
    if (recording) stopProductionRecording();
    else startProductionRecording();
  }

  function buildInstantReplay(seconds) {
    const cutoff = Date.now() - seconds * 1000;
    const parts = replayChunksRef.current
      .filter(chunk => chunk.time >= cutoff)
      .map(chunk => chunk.blob);

    if (!parts.length) {
      setInstantReplayStatus("BUFFER NOT READY");
      return;
    }

    if (instantReplayUrl) {
      URL.revokeObjectURL(instantReplayUrl);
    }

    const type = parts[0]?.type || "video/webm";
    const blob = new Blob(parts, { type });
    const url = URL.createObjectURL(blob);

    setInstantReplaySeconds(seconds);
    setInstantReplayUrl(url);
    setInstantReplayMode("preview");
    setInstantReplayStatus(`REPLAY ${seconds}S READY`);
  }

  function playInstantReplay() {
    if (!instantReplayUrl) return;

    setInstantReplayMode("program");
    requestAnimationFrame(() => {
      const video = instantReplayVideoRef.current;
      if (video) {
        video.currentTime = 0;
        video.playbackRate = instantReplayRate;
        video.play?.().catch(() => {});
      }
    });
  }

  function setReplaySpeed(rate) {
    const nextRate = Number(rate);
    if (![0.25, 0.5, 1].includes(nextRate)) return;

    setInstantReplayRate(nextRate);
    const video = instantReplayVideoRef.current;
    if (video) video.playbackRate = nextRate;

    const label = nextRate === 1 ? "NORMAL" : `${nextRate}X SLOW MO`;
    setInstantReplayStatus(`REPLAY ${instantReplaySeconds}S • ${label}`);
  }

  function returnToLive() {
    setInstantReplayMode("live");
    setInstantReplayStatus("BUFFERING 30S");
  }

  function readZoomCapability(mediaStream) {
    const videoTrack = mediaStream?.getVideoTracks?.()[0];
    const capabilities = videoTrack?.getCapabilities?.();
    const zoom = capabilities?.zoom;
    setTorchSupported(cameraTorchSupported(videoTrack));
    torchRequestedRef.current = videoTrack?.getSettings?.()?.torch === true;
    setTorchOn(torchRequestedRef.current);

    if (
      zoom &&
      Number.isFinite(zoom.min) &&
      Number.isFinite(zoom.max)
    ) {
      const settings = videoTrack.getSettings?.() || {};
      const value = Number.isFinite(settings.zoom)
        ? settings.zoom
        : zoom.min;

      setZoomRange({
        min: zoom.min,
        max: zoom.max,
        step: zoom.step || 0.1
      });
      zoomValueRef.current = value;
      setZoomValue(value);
    } else {
      setZoomRange(null);
      zoomValueRef.current = 1;
      setZoomValue(1);
    }
  }

  async function changeZoom(direction, mediaStream = stream) {
    const videoTrack = mediaStream?.getVideoTracks?.()[0];
    if (!videoTrack) return false;

    return queueCameraTrackChange(videoTrack, async () => {
      const capabilities = videoTrack.getCapabilities?.() || {};
      const settings = videoTrack.getSettings?.() || {};
      const liveZoomRange = capabilities.zoom;

      // Some iOS/Android browsers accept zoom constraints even when they do not
      // expose a zoom capability object. Do not bail out just because the
      // capability is missing.
      const min = Number.isFinite(liveZoomRange?.min) ? liveZoomRange.min : 1;
      const max = Number.isFinite(liveZoomRange?.max) ? liveZoomRange.max : 5;
      const step = Math.max(
        Number.isFinite(liveZoomRange?.step) ? liveZoomRange.step : 0.15,
        0.1
      );

      const reportedZoom = Number(settings.zoom);
      const current = Number.isFinite(reportedZoom)
        ? reportedZoom
        : Math.min(max, Math.max(min, zoomValueRef.current || min));

      const next = Math.min(
        max,
        Math.max(min, current + (direction * step))
      );

      if (Math.abs(next - current) < 0.0001) return true;

      const attempts = [
        { advanced: [{ zoom: next }] },
        { zoom: next },
        { advanced: [{ zoom: { ideal: next } }] }
      ];

      let lastError = null;

      for (const constraints of attempts) {
        try {
          await videoTrack.applyConstraints(cameraConstraints(videoTrack, constraints));

          const after = videoTrack.getSettings?.() || {};
          const actualZoom = Number(after.zoom);

          zoomValueRef.current = Number.isFinite(actualZoom)
            ? actualZoom
            : next;
          setZoomValue(zoomValueRef.current);
          setZoomRange({ min, max, step });

          return true;
        } catch (error) {
          lastError = error;
        }
      }

      console.warn("Urban Director Studio zoom unavailable", lastError);
      return false;
    });
  }

  function stopZoomHold() {
    if (zoomHoldTimer.current) {
      window.clearInterval(zoomHoldTimer.current);
      zoomHoldTimer.current = null;
    }
  }

  function startZoomHold(direction, mediaStream = stream) {
    stopZoomHold();
    changeZoom(direction, mediaStream);
    zoomHoldTimer.current = window.setInterval(() => {
      changeZoom(direction, mediaStream);
    }, 90);
  }

  function sendDirectorZoom(camera, action, direction = 0) {
    if (!camera?.socketId) return;
    socket.emit("camera:control", {
      room: roomCode,
      target: camera.socketId,
      command: "zoom",
      action,
      direction
    });
  }

  async function setCameraTorch(enabled, mediaStream = stream) {
    const videoTrack = mediaStream?.getVideoTracks?.()[0];
    if (!videoTrack) return false;
    torchRequestedRef.current = Boolean(enabled);
    try {
      const actual = await setTrackTorch(videoTrack, enabled);
      setTorchOn(actual);
      setSignalStatus(actual ? "CAMERA LIGHT ON" : "CAMERA LIGHT OFF");
      return true;
    } catch (error) {
      const actual = videoTrack.getSettings?.()?.torch;
      if (typeof actual === "boolean") {
        setTorchOn(actual);
        torchRequestedRef.current = actual;
      }
      setSignalStatus("CAMERA LIGHT DID NOT CHANGE — TRY AGAIN");
      console.warn("Urban Director Studio camera light unavailable", error);
      return false;
    }
  }

  async function toggleCameraTorch() {
    await setCameraTorch(!torchRequestedRef.current);
  }

  function sendDirectorTorch(camera) {
    if (!camera?.socketId) return;
    const next = !remoteTorchState[camera.socketId];
    setRemoteTorchState(current => ({
      ...current,
      [camera.socketId]: next
    }));
    socket.emit("camera:control", {
      room: roomCode,
      target: camera.socketId,
      command: "torch",
      enabled: next
    });
  }

  async function flipCamera() {
    if (!stream) return;

    const nextFacing =
      facingMode === "environment" ? "user" : "environment";
    const profile = qualityProfiles[qualityProfile];
    const oldVideoTracks = stream.getVideoTracks();
    const currentVideoTrack = oldVideoTracks[0];
    const currentDeviceId = currentVideoTrack?.getSettings?.().deviceId || "";
    const audioTracks = stream.getAudioTracks();

    try {
      setSignalStatus("SWITCHING CAMERA");
      setSelectedVideoDevice("");

      const baseVideoConstraints = {
        width: { ideal: profile.width },
        height: { ideal: profile.height },
        frameRate: { ideal: profile.fps, max: profile.fps }
      };

      // Android often refuses to hand the rear camera back while the front
      // camera track is still active. Release the active lens first.
      oldVideoTracks.forEach(track => {
        try {
          track.stop();
        } catch {}
      });

      // Give Android a moment to release the camera hardware.
      await new Promise(resolve => window.setTimeout(resolve, 120));

      let replacementStream = null;
      let lastError = null;

      try {
        replacementStream = await navigator.mediaDevices.getUserMedia({
          video: {
            ...baseVideoConstraints,
            facingMode: { exact: nextFacing }
          },
          audio: false
        });
      } catch (error) {
        lastError = error;
      }

      // Fallback for Android devices that do not honor exact facingMode.
      if (!replacementStream) {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const videoDevices = devices.filter(device => device.kind === "videoinput");
          const facingWords =
            nextFacing === "environment"
              ? /back|rear|environment|world|main/i
              : /front|user|selfie|face/i;

          const preferredDevice =
            videoDevices.find(
              device =>
                device.deviceId &&
                device.deviceId !== currentDeviceId &&
                facingWords.test(device.label || "")
            ) ||
            videoDevices.find(
              device =>
                device.deviceId &&
                device.deviceId !== currentDeviceId
            );

          if (preferredDevice) {
            replacementStream = await navigator.mediaDevices.getUserMedia({
              video: {
                ...baseVideoConstraints,
                deviceId: { exact: preferredDevice.deviceId }
              },
              audio: false
            });
          }
        } catch (error) {
          lastError = error;
        }
      }

      // Last resort: ask the browser for the requested side after the old
      // hardware has already been released.
      if (!replacementStream) {
        try {
          replacementStream = await navigator.mediaDevices.getUserMedia({
            video: {
              ...baseVideoConstraints,
              facingMode: { ideal: nextFacing }
            },
            audio: false
          });
        } catch (error) {
          lastError = error;
        }
      }

      const newVideoTrack = replacementStream?.getVideoTracks?.()[0];
      if (!newVideoTrack) {
        throw lastError || new Error("No replacement camera track available");
      }

      const replaceJobs = [];

      Object.values(peers.current).forEach(peer => {
        const sender = peer
          .getSenders()
          .find(candidate => candidate.track?.kind === "video");

        if (sender) {
          replaceJobs.push(
            sender
              .replaceTrack(newVideoTrack)
              .then(() => optimizeVideoSender(sender, qualityProfile))
          );
        }
      });

      await Promise.all(replaceJobs);

      const nextStream = new MediaStream([
        newVideoTrack,
        ...audioTracks
      ]);

      const actualFacing = newVideoTrack.getSettings?.().facingMode;
      setFacingMode(
        actualFacing === "user" || actualFacing === "environment"
          ? actualFacing
          : nextFacing
      );
      setStream(nextStream);
      readZoomCapability(nextStream);
      await refreshVideoInputs();

      setSignalStatus(
        Object.keys(peers.current).length
          ? "LIVE TO DIRECTOR"
          : "CAMERA READY"
      );
    } catch (error) {
      console.error("Urban Director Studio camera flip failed", error);
      setSignalStatus("CAMERA SWITCH FAILED");
    }
  }

  async function enableLiveShield() {
    setLiveShieldEnabled(true);

    try {
      if ("wakeLock" in navigator) {
        wakeLock.current = await navigator.wakeLock.request("screen");
      }
    } catch (error) {
      console.warn("Urban Director Studio wake lock unavailable", error);
    }

    setShowCallShield(true);
  }

  async function disableLiveShield() {
    setLiveShieldEnabled(false);

    try {
      await wakeLock.current?.release?.();
    } catch (error) {
      console.warn("Urban Director Studio wake lock release failed", error);
    }

    wakeLock.current = null;
  }

    function stopTelemetrySharing() {
    setTelemetryAllowed(false);
    setCameraTelemetry(current => ({
      ...current,
      battery: null,
      charging: null,
      network: null,
      status: "NOT SHARED"
    }));

    if (socket.connected) {
      socket.emit("camera:telemetry", {
        room: roomCode,
        battery: null,
        charging: null,
        network: null,
        telemetryConsent: false,
        support: {
          battery: Boolean(navigator.getBattery || Capacitor.isNativePlatform()),
          network: Boolean(
            navigator.connection ||
            navigator.mozConnection ||
            navigator.webkitConnection
          )
        }
      });
    }
  }

async function completeCameraStartup() {
    if (!telemetryAllowed || cameraSetupBusy) return;

    setCameraSetupBusy(true);
    try {
      const connected = await enableCamera();
      if (connected) setCameraSetupOpen(false);
    } finally {
      setCameraSetupBusy(false);
    }
  }

async function enableCamera() {
    try {
      if (!networkId || !cameraJoinToken) {
        throw new Error("This camera link is missing its Urban Director Studio network access token. Scan the company's current QR code again.");
      }
      setSignalStatus("REQUESTING CAMERA");

      const profile = qualityProfiles[qualityProfile];

      const videoConstraints = selectedVideoDevice
        ? {
            deviceId: { exact: selectedVideoDevice },
            width: { ideal: profile.width },
            height: { ideal: profile.height },
            frameRate: { ideal: profile.fps, max: profile.fps }
          }
        : {
            facingMode: { ideal: facingMode },
            width: { ideal: profile.width },
            height: { ideal: profile.height },
            frameRate: { ideal: profile.fps, max: profile.fps }
          };

      const audioConstraints = selectedAudioDevice
        ? {
            deviceId: { exact: selectedAudioDevice },
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        : {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          };

      let media;
      if (cameraSourceMode === "smart-glasses") {
        setSignalStatus("CONNECTING SMART GLASSES");
        const glassesVideo = await startSmartGlassesStream({ fps: profile.fps });
        const microphone = await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: audioConstraints
        });
        media = new MediaStream([
          ...glassesVideo.getVideoTracks(),
          ...microphone.getAudioTracks()
        ]);
      } else {
        media = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: audioConstraints
        });
      }

      setStream(media);
      readZoomCapability(media);

      try {
        if ("wakeLock" in navigator && !wakeLock.current) {
          wakeLock.current = await navigator.wakeLock.request("screen");
        }
      } catch (error) {
        console.warn("Urban Director Studio automatic camera wake lock unavailable", error);
      }
      await refreshVideoInputs();

      const queueIce = (peerId, candidate) => {
        if (!candidate) return;
        if (!pendingIce.current[peerId]) {
          pendingIce.current[peerId] = [];
        }
        pendingIce.current[peerId].push(candidate);
      };

      const flushIce = async peerId => {
        const peer = peers.current[peerId];
        if (!peer?.remoteDescription) return;

        const queued = pendingIce.current[peerId] || [];
        delete pendingIce.current[peerId];

        for (const candidate of queued) {
          try {
            await peer.addIceCandidate(candidate);
          } catch (error) {
            console.error("Camera queued ICE error", error);
          }
        }
      };

      const handleOffer = async ({ from, offer }) => {
        cameraLastOfferAtRef.current = Date.now();
        setCameraMediaConnected(false);
        let iceServers;
        try {
          iceServers = await getDirectorIceServers({ network: networkId, room: roomCode, join: cameraJoinToken });
        } catch (error) {
          console.error("Camera relay configuration failed", error);
          setSignalStatus("MEDIA RELAY UNAVAILABLE — CHECK CONNECTION");
          return;
        }
        peers.current[from]?.close();

        let peer;
        try {
          peer = createPeerConnection({
            iceServers,
            onIceCandidate: candidate => {
              socket.emit("webrtc:ice", {
                target: from,
                candidate
              });
            },

            onConnectionState: state => {
              if (state === "connecting") {
                setSignalStatus("WEBRTC CONNECTING");
              } else if (state === "connected") {
                setCameraMediaConnected(true);
                setSignalStatus("LIVE TO DIRECTOR");
              } else if (state === "failed") {
                setCameraMediaConnected(false);
                setSignalStatus("WEBRTC FAILED");
              } else if (state === "disconnected") {
                setCameraMediaConnected(false);
                setSignalStatus("WEBRTC DISCONNECTED");
              }
            }
          });

          peers.current[from] = peer;

          media.getTracks().forEach(track => {
            const sender = peer.addTrack(track, media);
            if (track.kind === "video") {
              optimizeVideoSender(sender, qualityProfile);
            }
          });

          await peer.setRemoteDescription(offer);
          await flushIce(from);

          const answer = await peer.createAnswer();
          await peer.setLocalDescription(answer);

          socket.emit("webrtc:answer", {
            target: from,
            answer: peer.localDescription
          });

          setSignalStatus("ANSWER SENT");
        } catch (error) {
          peer?.close();
          console.error("Camera offer error", error);
          setSignalStatus(`VIDEO LINK FAILED: ${error.message}`);
        }
      };

      const handleIce = async ({ from, candidate }) => {
        if (!candidate) return;

        const peer = peers.current[from];

        if (!peer || !peer.remoteDescription) {
          queueIce(from, candidate);
          return;
        }

        try {
          await peer.addIceCandidate(candidate);
        } catch (error) {
          console.error("Camera ICE error", error);
        }
      };

      const handleRegistered = ({ slotId, directorAvailable }) => {
        setCameraRegistered(true);

        // A successful QR join does not guarantee media arrived. After a
        // stalled or lost SDP exchange, request a fresh Director offer.
        // The server verifies and rate-limits requests for this camera only.
        if (cameraRecoveryTimerRef.current) clearInterval(cameraRecoveryTimerRef.current);
        cameraLastOfferAtRef.current = Date.now();
        cameraRecoveryTimerRef.current = window.setInterval(() => {
          if (!socket.connected || document.visibilityState === "hidden") return;
          const connected = Object.values(peers.current).some(peer => peer.connectionState === "connected");
          if (connected || Date.now() - cameraLastOfferAtRef.current < 11000) return;
          cameraLastOfferAtRef.current = Date.now();
          setSignalStatus("RETRYING CAMERA VIDEO CONNECTION");
          socket.emit("camera:request-offer", { room: roomCode });
        }, 8000);

        if (slotId) {
          assignedSlotRef.current = Number(slotId);
          setAssignedSlot(Number(slotId));
        }

        setSignalStatus(
          directorAvailable
            ? `CAM ${String(slotId || assignedSlot).padStart(2, "0")} CONNECTED / READY`
            : `CAM ${String(slotId || assignedSlot).padStart(2, "0")} WAITING FOR DIRECTOR`
        );
      };

      const handleReplaced = payload => {
        media.getTracks().forEach(track => track.stop());
        stopCamera();
        setCameraInterrupted(true);
        setCameraResumeStatus(payload?.message || "Camera moved to another window.");
        setSignalStatus("CAMERA MOVED TO ANOTHER WINDOW");
      };

      const handleRejected = payload => {
        setCameraRegistered(false);
        setCameraMediaConnected(false);
        setSignalStatus(payload?.message || "CAMERA COULD NOT JOIN");
        setCameraInterrupted(true);
        setCameraResumeStatus(payload?.message || "Camera could not join this production. Reconnect to try again.");
      };

      const handleProgramStatus = ({ liveSlots = [] }) => {
        setIsOnAir(
          liveSlots.map(Number).includes(Number(assignedSlotRef.current))
        );
      };

      const handleCameraControl = payload => {
        if (payload?.command === "zoom") {
          if (payload.action === "start") {
            const direction = Number(payload.direction) < 0 ? -1 : 1;
            startZoomHold(direction, media);
          } else if (payload.action === "stop") {
            stopZoomHold();
          }
          return;
        }

        if (payload?.command === "torch") {
          setCameraTorch(Boolean(payload.enabled), media);
        }
      };

      const handleConnect = () => {
        setSignalStatus("SIGNAL CONNECTED");

        socket.emit("camera:join", {
          room: roomCode,
          name: cameraName.trim() || "USER",
          clientId: cameraClientId()
        });
      };

      const handleDisconnect = () => {
        setCameraRegistered(false);
        setCameraMediaConnected(false);
        setSignalStatus("SIGNAL DISCONNECTED");
      };

      socket.off("connect");
      socket.off("disconnect");
      socket.off("webrtc:offer");
      socket.off("webrtc:ice");
      socket.off("camera:registered");
      socket.off("camera:rejected");
      socket.off("camera:replaced");
      socket.off("program:update");
      socket.off("program:status");
      socket.off("camera:control");

      socket.on("connect", handleConnect);
      socket.on("disconnect", handleDisconnect);
      socket.on("webrtc:offer", handleOffer);
      socket.on("webrtc:ice", handleIce);
      socket.on("camera:registered", handleRegistered);
      socket.on("camera:rejected", handleRejected);
      socket.on("camera:replaced", handleReplaced);
      listenForProgramStatus(socket, handleProgramStatus);
      socket.on("camera:control", handleCameraControl);

      socket.setNetwork(networkId, cameraJoinToken, cameraSignalTicket);
      socket.setRoom(roomCode);
      socket.connect();
      return true;
    } catch (error) {
      if (cameraSourceMode === "smart-glasses") {
        await stopSmartGlassesStream();
      }
      setSignalStatus("CAMERA ACCESS FAILED");
      alert(`Camera access failed: ${error.message}`);
      return false;
    }
  }

  async function openDirectorCamera(facing = directorFacingMode) {
    if (showCamera || directorCameraSwitchingRef.current) return;

    if (!navigator.mediaDevices?.getUserMedia) {
      setDirectorCameraStatus("UNSUPPORTED");
      return;
    }

    directorCameraSwitchingRef.current = true;
    const previous = directorStreamRef.current;
    const previousFacing = directorFacingMode;

    try {
      setDirectorCameraStatus(previous ? "SWITCHING CAMERA" : "REQUESTING");
      const result = await acquireDirectorCamera(navigator.mediaDevices, {
        facing,
        previousStream: previous,
        previousFacing
      });

      directorStreamRef.current = result.stream;
      setDirectorFacingMode(result.facing);
      setDirectorStream(result.stream);
      setDirectorCameraStatus(result.restored
        ? "CAMERA SWITCH FAILED — ORIGINAL CAMERA RESTORED"
        : result.facing === "environment"
          ? "REAR CAMERA READY"
          : "FRONT CAMERA READY");
    } catch (error) {
      console.error("Urban Director Studio Director Cam failed", error);
      // Keep the running Program compositor and ingest alive even if the lens
      // could not change. Never stop its capture stream here.
      setDirectorCameraStatus(
        previous && previous.getVideoTracks().some(track => track.readyState === "live")
          ? "CAMERA SWITCH FAILED — LIVE FEED KEPT"
          : "CAMERA UNAVAILABLE — BROADCAST CONTINUES"
      );
    } finally {
      directorCameraSwitchingRef.current = false;
    }
  }

  async function enableDirectorCamera() {
    if (directorStreamRef.current) return;
    await openDirectorCamera("user");
  }

  async function switchDirectorCamera() {
    if (!directorStreamRef.current) return;
    const nextFacing =
      directorFacingMode === "user" ? "environment" : "user";
    await openDirectorCamera(nextFacing);
  }

  function stopDirectorCamera() {
    const previous = directorStreamRef.current;
    directorStreamRef.current = null;
    previous?.getTracks?.().forEach(track => track.stop());
    setDirectorStream(null);
    setDirectorCameraStatus("OFF");

    if (preview === DIRECTOR_SOURCE) {
      setPreview(mainCamera === DIRECTOR_SOURCE ? null : mainCamera);
      setPreviewDirty(true);
    }

    if (secondaryPreview === DIRECTOR_SOURCE) {
      setSecondaryPreview(null);
      setPreviewDirty(true);
    }

    if (mainCamera === DIRECTOR_SOURCE) {
      setMainCamera(null);
    }
  }

  function loadDemoStill(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const id = Number(demoSlotId);
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      setDemoStatus("CHOOSE A JPG, PNG, OR WEBP IMAGE");
      return;
    }
    if (cameraForSlot(id)) {
      setDemoStatus("THIS SLOT HAS A LIVE CAMERA — CHOOSE AN OFFLINE SLOT");
      return;
    }
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      if (demoUrlsRef.current[id]) URL.revokeObjectURL(demoUrlsRef.current[id]);
      demoUrlsRef.current[id] = url;
      setDemoStills(previous => ({ ...previous, [id]: { url, image, name: file.name } }));
      setDemoStatus("DEMO STILL READY — NOT A LIVE CAMERA");
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      setDemoStatus("COULD NOT READ THIS IMAGE");
    };
    image.src = url;
  }

  function clearDemoStill() {
    const id = Number(demoSlotId);
    if (demoUrlsRef.current[id]) {
      URL.revokeObjectURL(demoUrlsRef.current[id]);
      delete demoUrlsRef.current[id];
    }
    setDemoStills(previous => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    setDemoStatus("DEMO STILL REMOVED");
  }

  function previewDemoStill() {
    if (!demoStills[demoSlotId]) return;
    setCompositionMode("nine");
    setPreview(demoSlotId);
    setPreviewDirty(true);
  }

  function stopScreenShare() {
    const capture = screenStreamRef.current;
    screenStreamRef.current = null;
    capture?.getTracks?.().forEach(track => track.stop());
    setScreenStream(null);
    setScreenShareStatus("SCREEN SHARE OFF");
  }

  async function startScreenShare(asSocial = false) {
    if (asSocial && !socialConfirmed) {setScreenShareStatus("Confirm an independent guest source before capturing.");return;}
    if ([programComposition.primary,programComposition.secondary].includes(SCREEN_SOURCE) && !standby) {setScreenShareStatus("Take another camera before replacing the shared source.");return;}
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setScreenShareStatus("SCREEN / WINDOW SHARING REQUIRES A SUPPORTED DESKTOP BROWSER. iPhone / iPad cannot share other apps here; open Studio in desktop Chrome to share a screen.");
      return;
    }
    try {
      // Permission must follow the operator's button click.
      const capture = validateScreenCapture(await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }));
      stopScreenShare();
      screenStreamRef.current = capture;
      setSocialReturn(asSocial === true);
      updateCameraAudio(SCREEN_SOURCE,{muted:true,solo:false});
      capture.getVideoTracks()[0]?.addEventListener("ended", () => {
        if (screenStreamRef.current !== capture) return;
        screenStreamRef.current = null;
        capture.getTracks().forEach(track => track.stop());
        setScreenStream(null);
        setScreenShareStatus("SCREEN CAPTURE ENDED — RETURN TO A CAMERA");
      }, { once: true });
      setScreenStream(capture);
      setCompositionMode("single");
      setPreview(SCREEN_SOURCE);
      setPreviewDirty(true);
      setScreenShareStatus(`SCREEN IS IN PREVIEW — press TAKE to send it to Program and the broadcast. ${capture.getAudioTracks().length ? "Source audio available in the mixer." : "No shared audio: Chrome tab sharing offers audio when supported; window audio depends on your browser / Mac."}`);
    } catch (error) {
      setScreenShareStatus(screenCaptureError(error));
    }
  }

  function putScreenInPreview() {
    if (!screenStream) return;
    setCompositionMode("single");
    setPreview(SCREEN_SOURCE);
    setPreviewDirty(true);
  }

  function putScreenInPip() {
    if (!screenStream) return;
    const main = preview === SCREEN_SOURCE ? mainCamera : preview || mainCamera;
    if (!main || main === SCREEN_SOURCE) {
      setScreenShareStatus("CHOOSE A CAMERA BEFORE ADDING SCREEN PiP");
      return;
    }
    setPreview(main);
    setCompositionMode("pip");
    setSecondaryPreview(SCREEN_SOURCE);
    setPreviewDirty(true);
  }

  function putDirectorInPreview() {
    if (!directorStream) return;
    setCompositionMode("single");
    setPreview(DIRECTOR_SOURCE);
    setPreviewDirty(true);
  }

  function putDirectorInPip() {
    if (!directorStream) return;

    let primary = preview;
    if (primary === DIRECTOR_SOURCE) {
      primary = mainCamera;
      setPreview(primary);
    }

    setCompositionMode("pip");
    setSecondaryPreview(DIRECTOR_SOURCE);
    setPreviewDirty(true);
  }

  function stopCamera() {
    setCameraMediaConnected(false);
    if (cameraRecoveryTimerRef.current) {
      clearInterval(cameraRecoveryTimerRef.current);
      cameraRecoveryTimerRef.current = null;
    }
    stream?.getTracks().forEach(track => track.stop());
    if (cameraSourceMode === "smart-glasses") {
      stopSmartGlassesStream();
    }
    wakeLock.current?.release?.().catch?.(() => {});
    wakeLock.current = null;

    Object.values(peers.current).forEach(peer => peer.close());
    peers.current = {};
    pendingIce.current = {};

    socket.off("connect");
    socket.off("disconnect");
    socket.off("webrtc:offer");
    socket.off("webrtc:ice");
    socket.off("camera:registered");
    socket.off("camera:rejected");
    socket.off("camera:replaced");
    socket.off("program:update");
    socket.off("program:status");
    socket.disconnect();

    setStream(null);
    setCameraRegistered(false);
    setIsOnAir(false);
    setZoomRange(null);
    setZoomValue(1);
    setSignalStatus("OFFLINE");
    disableLiveShield();
  }

  function applyProgramComposition(nextComposition) {
    setProgram(nextComposition.primary);
    setProgramComposition(nextComposition);
    setProgramTransition(current => ({
      type: transition,
      duration: transition === "CUT" ? 0 : duration,
      key: current.key + 1
    }));
  }

  function take() {
    if (!preview) return;

    const nextSecondary =
      compositionMode === "single" || compositionMode === "nine"
        ? null
        : secondaryPreview;

    const compositionChanged =
      programComposition.mode !== compositionMode ||
      programComposition.primary !== preview ||
      programComposition.secondary !== nextSecondary;

    if (previewDirty || compositionChanged) {
      applyProgramComposition({
        mode: compositionMode,
        primary: preview,
        secondary: nextSecondary
      });
      setPreviewDirty(false);
      return;
    }

    if (
      mainCamera && (
        programComposition.mode !== "single" ||
        programComposition.primary !== mainCamera
      )
    ) {
      applyProgramComposition({
        mode: "single",
        primary: mainCamera,
        secondary: null
      });
    }
  }

  function chooseCompositionMode(mode) {
    setCompositionMode(mode);
    setPreviewDirty(true);
  }

  function _loadLocalClip(file) {
    if (!file) return;

    if (localClipUrl.current) {
      URL.revokeObjectURL(localClipUrl.current);
    }

    const url = URL.createObjectURL(file);
    localClipUrl.current = url;

    setLocalClip({
      name: file.name,
      size: file.size,
      type: file.type,
      url
    });

    setShowReplayEditor(true);
  }

  function dropCameraOnPreview(slotId) {
    if (!slotId) return;

    if (!preview || compositionMode === "single" || compositionMode === "nine") {
      setPreview(slotId);
      setPreviewDirty(true);
      return;
    }

    if (preview === slotId) {
      return;
    }

    setSecondaryPreview(slotId);
    setPreviewDirty(true);
  }

  useEffect(() => {
    let cancelled = false;

    queueMicrotask(() => {
      if (cancelled) return;

      setCameraAudio(current => {
        const next = { ...current };

        wirelessCameras.forEach(camera => {
          if (!next[camera.socketId]) {
            next[camera.socketId] = { volume: 1, muted: true, solo: false };
          }
        });

        if (directorStream && !next[DIRECTOR_SOURCE]) {
          next[DIRECTOR_SOURCE] = { volume: 1, muted: true, solo: false };
        }
        if (screenStream?.getAudioTracks?.().length && !next[SCREEN_SOURCE]) {
          next[SCREEN_SOURCE] = { volume: 1, muted: true, solo: false };
        }

        Object.keys(next).forEach(id => {
          const isRemoteCamera =
            wirelessCameras.some(camera => camera.socketId === id);
          const isDirectorCamera =
            id === DIRECTOR_SOURCE && Boolean(directorStream);
          const isSharedScreen = id === SCREEN_SOURCE &&
            Boolean(screenStream?.getAudioTracks?.().length);

          if (!isRemoteCamera && !isDirectorCamera && !isSharedScreen) {
            delete next[id];
          }
        });

        return next;
      });
    });

    return () => {
      cancelled = true;
    };
  }, [wirelessCameras, directorStream, screenStream]);

  const anySolo = Object.values(cameraAudio).some(channel => channel.solo);
  const followingProgramAudioId =
    programComposition.primary === DIRECTOR_SOURCE || programComposition.primary === SCREEN_SOURCE
      ? programComposition.primary
      : wirelessCameras.find(camera => camera.slotId === programComposition.primary)?.socketId;

  const effectiveCameraVolume = useCallback(camera => {
    const channel = cameraAudio[camera.socketId] || { volume: 1, muted: true, solo: false };
    const selectedByMaster =
      masterAudioSource === "mix" || masterAudioSource === camera.socketId ||
      (masterAudioSource === "follow" && followingProgramAudioId === camera.socketId);
    const audibleBySolo = !anySolo || channel.solo;

    if (!selectedByMaster || !audibleBySolo || channel.muted) return 0;
    return Math.max(0, Math.min(1, Number(channel.volume ?? 1)));
  }, [cameraAudio, masterAudioSource, anySolo, followingProgramAudioId]);

  const effectiveDirectorVolume = () => {
    const channel = cameraAudio[DIRECTOR_SOURCE] || {
      volume: 1,
      muted: true,
      solo: false
    };
    const selectedByMaster =
      masterAudioSource === "mix" || masterAudioSource === DIRECTOR_SOURCE ||
      (masterAudioSource === "follow" && followingProgramAudioId === DIRECTOR_SOURCE);
    const audibleBySolo = !anySolo || channel.solo;

    if (!selectedByMaster || !audibleBySolo || channel.muted) return 0;
    return Math.max(0, Math.min(1, Number(channel.volume ?? 1)));
  };

  const updateCameraAudio = (socketId, patch) => {
    setCameraAudio(current => ({
      ...current,
      [socketId]: {
        volume: 1,
        muted: true,
        solo: false,
        ...(current[socketId] || {}),
        ...patch
      }
    }));
  };

  useEffect(() => {
    wirelessCameras.forEach(camera => {
      const el = audioElements.current[camera.socketId];
      if (!el) return;
      const volume = effectiveCameraVolume(camera);
      el.volume = volume;
      el.muted = volume === 0;
      el.play?.().catch(() => {});
    });

    if (!directorStream && masterAudioSource === DIRECTOR_SOURCE) {
      queueMicrotask(() => setMasterAudioSource("mix"));
    }
  }, [
    cameraAudio,
    masterAudioSource,
    wirelessCameras,
    remoteStreams,
    directorStream,
    effectiveCameraVolume
  ]);

  if (showSplash) {
    return <ScenePilotSplash cameraMode={showCamera} />;
  }

  if (showCamera) {
    return (
      <div className={`operator-shell ${operatorControlsCollapsed ? "controls-collapsed" : ""} ${cameraSetupOpen ? "setup-active" : ""}`}>
        {mediaRelayLimited && <div role="alert" style={{ padding: 8, background: "#624100", color: "#fff", fontSize: 11, fontWeight: 800 }}>TURN RELAY UNAVAILABLE — VIDEO MAY FAIL BETWEEN DIFFERENT NETWORKS</div>}
        <header className="operator-header">
          <div>
            <span className="eyebrow">URBAN DIRECTOR STUDIO CAMERA</span>
            <h1>Camera Operator</h1>
          </div>
          <span className="room-pill">{network?.name || "URBAN DIRECTOR STUDIO NETWORK"} • ROOM {roomCode}</span>
        </header>

        {cameraSetupOpen && (
          <div className="camera-startup-gate" role="dialog" aria-modal="true" aria-label="Camera startup setup">
            <div className="camera-startup-card">
              <div className="camera-startup-brand">
                <span className="eyebrow">URBAN DIRECTOR STUDIO CAMERA</span>
                <h2>Two quick permissions</h2>
                <p>Finish these two steps before the camera operator screen opens.</p>
              </div>

              {!Capacitor.isNativePlatform() && !navigator.getBattery && nativeCameraLink(window.location.search) && (
                <div className="camera-battery-app-note">
                  <strong>Want iPhone battery status?</strong>
                  <p>Open the installed phone app to share its battery level. Browser camera video works without a battery reading.</p>
                  <a href={nativeCameraLink(window.location.search)}>OPEN IPHONE APP</a>
                  <small>If it is not installed, install Urban Director Studio from TestFlight on this phone, or continue below for browser video.</small>
                </div>
              )}

              <div className={`camera-startup-step ${telemetryAllowed ? "complete" : "active"}`}>
                <div className="camera-startup-step-number">{telemetryAllowed ? "✓" : "1"}</div>
                <div className="camera-startup-step-copy">
                  <strong>ALLOW DEVICE TELEMETRY</strong>
                  <span>Share battery and network quality with the Director. Location is not requested.</span>
                </div>
                <button
                  type="button"
                  className={telemetryAllowed ? "accepted" : ""}
                  disabled={telemetryAllowed}
                  onClick={() => setTelemetryAllowed(true)}
                >
                  {telemetryAllowed ? "ACCEPTED" : "ALLOW"}
                </button>
              </div>

              <div className={`camera-startup-step ${telemetryAllowed && !stream ? "active" : ""} ${stream ? "complete" : ""}`}>
                <div className="camera-startup-step-number">{stream ? "✓" : "2"}</div>
                <div className="camera-startup-step-copy">
                  <strong>CAMERA + MICROPHONE</strong>
                  <span>Allow the phone camera and microphone so the Director can receive this feed.</span>
                </div>
                <button
                  type="button"
                  disabled={!telemetryAllowed || cameraSetupBusy || Boolean(stream)}
                  onClick={completeCameraStartup}
                >
                  {stream ? "CONNECTED" : cameraSetupBusy ? "OPENING…" : "ENABLE"}
                </button>
              </div>

              <div className="camera-startup-footer">
                <span>{telemetryAllowed ? "STEP 1 COMPLETE" : "START WITH STEP 1"}</span>
                <strong>{telemetryAllowed ? "NEXT: ENABLE CAMERA + MICROPHONE" : "2 STEPS TO JOIN"}</strong>
              </div>
            </div>
          </div>
        )}

        <main className="operator-main">
          <div className="phone-monitor">
            {cameraResumeStatus && (
              <div className={`camera-resume-notice ${cameraInterrupted ? "interrupted" : "resumed"}`} role="status" aria-live="polite">
                <strong>{cameraInterrupted ? "CAMERA INTERRUPTED" : "CAMERA RESTORED"}</strong>
                <span>{cameraResumeStatus}</span>
                {cameraInterrupted && (
                  <button
                    type="button"
                    onClick={async () => {
                      setCameraResumeStatus("RECONNECTING CAMERA…");
                      const videoTrack = stream?.getVideoTracks?.()[0];

                      if (!videoTrack || videoTrack.readyState === "ended") {
                        stopCamera();
                        await enableCamera();
                        return;
                      }

                      socket.setNetwork(networkId, cameraJoinToken, cameraSignalTicket);
                      socket.setRoom(roomCode);
                      socket.reconnect();
                      setCameraInterrupted(false);
                      setCameraResumeStatus("CAMERA SESSION RESUMED");
                    }}
                  >
                    RECONNECT
                  </button>
                )}
              </div>
            )}

            {stream ? (
              <video ref={cameraVideo} autoPlay muted playsInline />
            ) : (
              <div className="camera-placeholder">
                <Camera size={52} />
                <strong>Camera not connected</strong>
                <span>Enable your camera to join the production.</span>
              </div>
            )}

            {stream && (
              <>
                <span className={`operator-live ${cameraMediaConnected ? (isOnAir ? "on-air" : "ready") : "waiting"}`} role="status" aria-live="polite">
                  <i /> {cameraMediaConnected ? (isOnAir ? "LIVE" : "VIDEO LINK CONNECTED") : "CAMERA OPEN — LINK PENDING"}
                </span>

                <div className={`on-air-banner ${cameraMediaConnected && isOnAir ? "live" : "standby"}`}>
                  {cameraMediaConnected && isOnAir ? (
                    <>
                      <Radio size={22}/>
                      <div>
                        <strong>LIVE — YOU ARE ON AIR</strong>
                        <span>CAMERA {String(assignedSlot).padStart(2, "0")} IS IN PROGRAM</span>
                      </div>
                    </>
                  ) : (
                    <>
                      <Camera size={22}/>
                      <div>
                        <strong>{cameraMediaConnected ? "VIDEO LINK CONNECTED — STANDBY" : "WAITING FOR DIRECTOR VIDEO LINK"}</strong>
                        <span>{cameraMediaConnected ? "Connected to Director; waiting to be placed on air." : cameraRegistered ? "Camera joined the room, but WebRTC video has not connected." : "Camera is open, but it has not joined the Director room yet."}</span>
                      </div>
                    </>
                  )}
                </div>

                <button
                  type="button"
                  className={`operator-controls-toggle ${operatorCommsAlert ? `has-alert alert-${operatorCommsAlert.type}` : ""}`}
                  onClick={() => {
                    setOperatorControlsCollapsed(value => !value);
                    if (operatorControlsCollapsed) {
                      setOperatorCommsAlert(null);
                      window.dispatchEvent(new CustomEvent("scenepilot:operator-alert-cleared"));
                    }
                  }}
                  aria-pressed={operatorControlsCollapsed}
                  title={operatorControlsCollapsed ? "Show camera controls" : "Hide camera controls"}
                >
                  {operatorControlsCollapsed ? <Maximize size={17}/> : <Minimize2 size={17}/>}
                  <span>
                    {operatorControlsCollapsed && operatorCommsAlert?.type === "ptt"
                      ? "DIRECTOR CALLING"
                      : operatorControlsCollapsed && operatorCommsAlert?.type === "message"
                        ? "NEW MESSAGE"
                        : operatorControlsCollapsed
                          ? "SHOW CONTROLS"
                          : "HIDE CONTROLS"}
                  </span>
                  {operatorControlsCollapsed && operatorCommsAlert && (
                    <i className="operator-alert-dot" aria-hidden="true"/>
                  )}
                </button>

                <div className="camera-live-controls">
                  <button
                    type="button"
                    className="camera-control-button"
                    onPointerDown={event => {
                      event.preventDefault();
                      event.currentTarget.setPointerCapture?.(event.pointerId);
                      startZoomHold(-1);
                    }}
                    onPointerUp={stopZoomHold}
                    onPointerCancel={stopZoomHold}
                    onPointerLeave={stopZoomHold}
                    onKeyDown={event => {
                      if ((event.key === "Enter" || event.key === " ") && !event.repeat) startZoomHold(-1);
                    }}
                    onKeyUp={event => {
                      if (event.key === "Enter" || event.key === " ") stopZoomHold();
                    }}
                    disabled={!zoomRange || zoomValue <= zoomRange.min}
                    title={zoomRange ? "Press and hold to zoom out" : "Optical zoom is unavailable on this camera"}
                  >
                    <ZoomOut size={24}/>
                    <span>ZOOM OUT</span>
                  </button>

                  <span className="zoom-readout">
                    {zoomRange ? `${zoomValue.toFixed(1)}×` : "1.0×"}
                  </span>

                  <button
                    type="button"
                    className="camera-control-button"
                    onPointerDown={event => {
                      event.preventDefault();
                      event.currentTarget.setPointerCapture?.(event.pointerId);
                      startZoomHold(1);
                    }}
                    onPointerUp={stopZoomHold}
                    onPointerCancel={stopZoomHold}
                    onPointerLeave={stopZoomHold}
                    onKeyDown={event => {
                      if ((event.key === "Enter" || event.key === " ") && !event.repeat) startZoomHold(1);
                    }}
                    onKeyUp={event => {
                      if (event.key === "Enter" || event.key === " ") stopZoomHold();
                    }}
                    disabled={!zoomRange || zoomValue >= zoomRange.max}
                    title={zoomRange ? "Press and hold to zoom in" : "Optical zoom is unavailable on this camera"}
                  >
                    <ZoomIn size={24}/>
                    <span>ZOOM IN</span>
                  </button>

                  <button
                    type="button"
                    className={`camera-control-button light-control ${torchOn ? "active" : ""}`}
                    onClick={toggleCameraTorch}
                    disabled={!torchSupported && !torchOn}
                    title={torchSupported ? "Turn camera light on or off" : "Camera light is unavailable on this device/browser"}
                  >
                    <Flashlight size={24}/>
                    <span>{torchOn ? "LIGHT ON" : "CAMERA LIGHT"}</span>
                  </button>

                  <button
                    type="button"
                    className="camera-control-button flip-control"
                    onClick={flipCamera}
                    title="Switch front / rear camera"
                  >
                    <RefreshCw size={24}/>
                    <span>SWITCH CAMERA</span>
                  </button>

                  <button
                    type="button"
                    className={`camera-control-button shield-control ${liveShieldEnabled ? "active" : ""}`}
                    onClick={liveShieldEnabled ? disableLiveShield : enableLiveShield}
                    title="Protect the live camera session from interruptions"
                  >
                    {liveShieldEnabled ? <ShieldCheck size={24}/> : <PhoneOff size={24}/>}
                    <span>{liveShieldEnabled ? "LIVE SHIELD ON" : "LIVE SHIELD"}</span>
                  </button>
                </div>

                <div className="operator-overlay">
                  <span>CAMERA {String(assignedSlot).padStart(2, "0")}</span>
                  <span>{qualityProfiles[qualityProfile].label}</span>
                  <span>{qualityProfiles[qualityProfile].fps} FPS</span>
                </div>
              </>
            )}
          </div>

          <section className="operator-card">
            <label>CAMERA NAME</label>
            <input
              value={cameraName}
              onChange={event => setCameraName(event.target.value)}
            />
            {!stream && (
              <>
                <div className="source-row">
                  <label>CAMERA SOURCE</label>
                  <div className="source-select-line">
                    <select
                      value={cameraSourceMode === "smart-glasses" ? "__smart_glasses__" : selectedVideoDevice}
                      onChange={event => {
                        const value = event.target.value;
                        if (value === "__smart_glasses__") {
                          setCameraSourceMode("smart-glasses");
                          setSelectedVideoDevice("");
                        } else {
                          setCameraSourceMode("phone");
                          setSelectedVideoDevice(value);
                        }
                      }}
                    >
                      <option value="">AUTO / PHONE CAMERA</option>
                      {smartGlassesSupportedHere() && (
                        <option value="__smart_glasses__">META SMART GLASSES • DEVELOPER PREVIEW</option>
                      )}
                      {videoInputs.map((device, index) => (
                        <option key={device.deviceId || index} value={device.deviceId}>
                          {device.label || `CAMERA SOURCE ${index + 1}`}
                        </option>
                      ))}
                    </select>
                    <button type="button" onClick={refreshVideoInputs}>
                      REFRESH
                    </button>
                  </div>
                  <small>
                    HDMI capture cards and USB cameras appear here when the browser can see them.
                    {smartGlassesSupportedHere() && " Meta smart glasses use the native wearable bridge in supported development builds."}
                  </small>
                </div>

                <div className="source-row">
                  <label>AUDIO SOURCE</label>
                  <div className="source-select-line">
                    <select
                      value={selectedAudioDevice}
                      onChange={event => setSelectedAudioDevice(event.target.value)}
                    >
                      <option value="">AUTO / DEVICE DEFAULT</option>
                      {audioInputs.map((device, index) => (
                        <option key={device.deviceId || index} value={device.deviceId}>
                          {device.label || `AUDIO INPUT ${index + 1}`}
                        </option>
                      ))}
                    </select>
                    <button type="button" onClick={refreshVideoInputs}>
                      REFRESH
                    </button>
                  </div>
                  <small>
                    USB audio interfaces, mixers, capture devices, Bluetooth microphones, and other system audio inputs appear here when iOS, Android, macOS, or the browser exposes them.
                  </small>
                </div>

                <div className="quality-row">
                  <label>VIDEO QUALITY</label>
                <select
                  value={qualityProfile}
                  onChange={event => setQualityProfile(event.target.value)}
                >
                  <option value="1080p">1080P / 30 FPS</option>
                  <option value="720p">720P / 30 FPS</option>
                  <option value="auto">AUTO / BANDWIDTH FRIENDLY</option>
                </select>
                </div>
              </>
            )}

            {!Capacitor.isNativePlatform() && !navigator.getBattery && nativeCameraLink(window.location.search) && (
              <div className="camera-battery-app-note">
                <strong>Battery status needs the phone app</strong>
                <p>This browser does not expose the iPhone battery level.</p>
                <a href={nativeCameraLink(window.location.search)} onClick={stopCamera}>SWITCH TO IPHONE APP</a>
              </div>
            )}
            <div className="telemetry-consent">
              <div>
                <strong>DEVICE TELEMETRY</strong>
                <span>
                  Share battery and network quality with the Director when this browser supports it.
                  Urban Director Studio does not request location for telemetry.
                </span>
              </div>

              {!telemetryAllowed ? (
                <button type="button" onClick={() => setTelemetryAllowed(true)}>
                  ALLOW DEVICE TELEMETRY
                </button>
              ) : (
                <button type="button" className="telemetry-stop" onClick={stopTelemetrySharing}>
                  STOP SHARING
                </button>
              )}
            </div>

            <div className="operator-status telemetry-status">
              <span>
                <Wifi size={17}/>
                {telemetryAllowed
                  ? cameraTelemetry.networkSupported
                    ? cameraTelemetry.network?.bars === 4
                      ? "NETWORK EXCELLENT"
                      : cameraTelemetry.network?.bars === 3
                        ? "NETWORK GOOD"
                        : cameraTelemetry.network?.bars === 2
                          ? "NETWORK FAIR"
                          : cameraTelemetry.network?.bars === 1
                            ? "NETWORK WEAK"
                            : "NETWORK LIMITED"
                    : "NETWORK UNSUPPORTED"
                  : "NETWORK NOT SHARED"}
              </span>

              <span>
                <BatteryFull size={17}/>
                {telemetryAllowed
                  ? cameraTelemetry.batterySupported
                    ? Number.isFinite(cameraTelemetry.battery)
                      ? `${cameraTelemetry.battery}%${cameraTelemetry.charging ? " CHARGING" : ""}`
                      : "BATTERY WAITING"
                    : "BATTERY: USE IPHONE APP"
                  : "BATTERY NOT SHARED"}
              </span>

              <span><Mic2 size={17}/> {stream ? "AUDIO ALLOWED" : "AUDIO PERMISSION ON START"}</span>
            </div>

            {!stream ? (
              <button className="enable-camera" onClick={enableCamera}>
                <Video size={20}/> ENABLE CAMERA + MICROPHONE
              </button>
            ) : (
              <button className="disconnect-camera" onClick={stopCamera}>
                DISCONNECT CAMERA
              </button>
            )}
          </section>

          <button className="return-director tips-trigger" onClick={() => setShowTips(true)}>
            <CircleHelp size={17}/> TIPS / HELP
          </button>

        </main>

        {showCallShield && (
          <div className="modal-backdrop" onClick={() => setShowCallShield(false)}>
            <div className="join-modal call-shield-modal" onClick={e => e.stopPropagation()}>
              <button className="modal-close" onClick={() => setShowCallShield(false)}><X/></button>
              <div className="join-icon"><PhoneOff size={29}/></div>
              <span className="eyebrow">URBAN DIRECTOR STUDIO LIVE SHIELD</span>
              <h2>Protect this camera phone</h2>
              <p>
                Urban Director Studio will keep the screen awake while Live Shield is on. Your browser cannot
                turn off cellular calls by itself, so enable the phone's Focus / Do Not Disturb mode
                before going live.
              </p>
              <div className="call-shield-steps">
                <strong>iPHONE</strong>
                <span>Open Control Center → Focus → Do Not Disturb.</span>
                <span>For the cleanest live session, silence people/apps and disable repeated-call bypass.</span>
                <strong>ANDROID</strong>
                <span>Open Quick Settings → Do Not Disturb.</span>
                <span>Set calls, messages and app interruptions to none for the production.</span>
              </div>
              <button className="camera-demo" onClick={() => setShowCallShield(false)}>
                DONE — RETURN TO CAMERA
              </button>
            </div>
          </div>
        )}

        {showTips && (
          <div className="modal-backdrop tips-backdrop" onClick={() => setShowTips(false)}>
            <div className="join-modal tips-modal" onClick={e => e.stopPropagation()}>
              <button className="modal-close" onClick={() => setShowTips(false)}><X/></button>
              <div className="join-icon"><CircleHelp size={29}/></div>
              <span className="eyebrow">URBAN DIRECTOR STUDIO CAMERA HELP</span>
              <h2>Camera operator tips</h2>
              <div className="tips-list">
                <p><strong>1.</strong> Enter a camera name before connecting.</p>
                <p><strong>2.</strong> Camera Source can use the phone camera, a USB webcam, or an HDMI capture device recognized by the browser.</p>
                <p><strong>3.</strong> Start with 1080P. Use 720P or Auto if bandwidth gets tight.</p>
                <p><strong>4.</strong> Choose ALLOW DEVICE TELEMETRY if you want the Director to see battery and browser-reported network quality. You can stop sharing at any time.</p>
                <p><strong>5.</strong> Tap Enable Camera + Microphone and allow the browser's native camera/microphone permission prompt.</p>
                <p><strong>6.</strong> Urban Director Studio assigns the next available camera slot automatically.</p>
                <p><strong>7.</strong> LIVE TO DIRECTOR means the WebRTC media connection is active.</p>
                <p><strong>8.</strong> Use FLIP to switch between the rear and front camera without leaving the production.</p>
                <p><strong>9.</strong> Zoom controls use the phone camera's hardware zoom when the browser supports it.</p>
                <p><strong>10.</strong> If the connection drops, leave the page open while Urban Director Studio reconnects.</p>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  const cameraForSlot = slotId =>
    wirelessCameras.find(camera => camera.slotId === slotId);

  const networkLabelForCamera = camera => {
    if (!camera) return "OFFLINE";

    const bars = camera.network?.bars;
    if (bars === 4) return "EXCELLENT";
    if (bars === 3) return "GOOD";
    if (bars === 2) return "FAIR";
    if (bars === 1) return "WEAK";

    if (camera.network?.source === "webrtc") return "CHECKING";
    if (camera.telemetryConsent === false) return "CHECKING";
    if (camera.telemetrySupport?.network === false && !camera.network) return "CHECKING";
    return camera.network ? "LIMITED" : "CHECKING";
  };

  const batteryLabelForCamera = cameraBatteryLabel;

  const displayNameForCamera = slotId => {
    if (!slotId) return "NO SOURCE SELECTED";
    if (slotId === DIRECTOR_SOURCE) return "DIRECTOR CAM";
    if (slotId === SCREEN_SOURCE) return socialReturn ? `${socialPlatform.toUpperCase()} RETURN` : "SCREEN / WINDOW";

    const savedName = cameraNames[String(slotId)] || cameraNames[slotId];
    if (savedName) return savedName;

    return `USER ${String(slotId).padStart(2, "0")}`;
  };

  const openSetNames = () => {
    const next = {};
    cameras.forEach(camera => {
      next[camera.id] = displayNameForCamera(camera.id);
    });
    setDraftCameraNames(next);
    setShowSetNames(true);
  };

  const saveCameraNames = event => {
    event?.preventDefault?.();

    const next = {};
    cameras.forEach(camera => {
      const value = String(draftCameraNames[camera.id] || "").trim().slice(0, 80);
      next[camera.id] = value || `CAM ${String(camera.id).padStart(2, "0")}`;
    });

    setCameraNames(next);

    window.dispatchEvent(
      new CustomEvent("scenepilot:camera-names", {
        detail: { roomCode, names: next }
      })
    );

    setShowSetNames(false);
  };

  const dropCameraOnMain = slotId => {
    const next =
      slotId === DIRECTOR_SOURCE || slotId === SCREEN_SOURCE ? slotId : Number(slotId);

    if (next === DIRECTOR_SOURCE) {
      if (!directorStream) return;
    } else if (next === SCREEN_SOURCE) {
      if (!screenStream) return;
    } else if (!next || next < 1 || next > 9 || (!cameraForSlot(next) && !demoStills[next])) {
      return;
    }

    setMainCamera(next);

  };

  const streamForSlot = slotId => {
    if (slotId === DIRECTOR_SOURCE) return directorStream;
    if (slotId === SCREEN_SOURCE) return screenStream;

    const camera = cameraForSlot(slotId);
    return camera ? remoteStreams[camera.socketId] : null;
  };

  const isProgramSlot = slotId => {
    if (!slotId) return false;
    if (instantReplayMode === "program") return false;

    if (programComposition.mode === "nine") return true;
    if (programComposition.mode === "split" || programComposition.mode === "pip") {
      return [programComposition.primary, programComposition.secondary].includes(slotId);
    }
    return programComposition.primary === slotId;
  };

  const renderSource = (slotId, variant = "preview") => {
    if (!slotId) {
      return (
        <div className={`fake-feed ${variant === "program" ? "program-feed" : "preview-feed"}`}>
          <Camera size={44}/>
          <strong>{variant === "program" ? "PROGRAM EMPTY" : "PREVIEW EMPTY"}</strong>
          <span>{variant === "program" ? "SELECT PREVIEW, THEN PRESS TAKE" : "SELECT A CAMERA FROM MULTIVIEW"}</span>
        </div>
      );
    }
    const liveStream = streamForSlot(slotId);
    if (!liveStream && demoStills[slotId]) {
      return <img className="composition-video demo-still-image" src={demoStills[slotId].url} alt={"Demo still for CAM " + slotId}/>;
    }
    const fallbackCamera = cameras.find(camera => camera.id === slotId);
    const liveCamera = cameraForSlot(slotId);

    if (liveStream) {
      return (
        <LiveStreamVideo
          stream={liveStream}
          className="composition-video"
        />
      );
    }

    return (
      <div className={`fake-feed ${variant === "program" ? "program-feed" : "preview-feed"}`}>
        <Camera size={44}/>
        <strong>
          {slotId === DIRECTOR_SOURCE
            ? "DIRECTOR CAM"
            : `CAM ${String(slotId).padStart(2,"0")}`}
        </strong>
        <span>
          {slotId === DIRECTOR_SOURCE
            ? "LOCAL SELFIE SOURCE"
            : liveCamera?.name || fallbackCamera?.name || "SOURCE"}
        </span>
      </div>
    );
  };

  const recordingBufferLevel =
    recordBufferedBytes >= 512 * 1024 * 1024
      ? "critical"
      : recordBufferedBytes >= 256 * 1024 * 1024
        ? "warning"
        : "normal";

  return (
    <div className="console">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark"><Radio size={25}/></div>
          <div>
            <h1>URBAN DIRECTOR STUDIO</h1>
            <span>LIVE PRODUCTION CONSOLE</span>
          </div>
        </div>

        <div className="production-title">
          <span>PRODUCTION</span>
          <strong>LIVE COMMAND • DIRECTOR CONTROL</strong>
        </div>

        <div className="top-actions">
          <span className="network"><i/> {signalStatus}{mediaRelayLimited && " • ⚠ RELAY OFFLINE — LIMITED NETWORK"}</span>
          <button className="camera-share-trigger" type="button" onClick={()=>{setShowGuests(true);socket.emit("guest:list",{});socket.emit("audience:list",{});}}><Users size={18}/> CHAT / GUESTS</button>
          <button className="camera-share-trigger" type="button" onClick={()=>document.getElementById("social-return-panel")?.scrollIntoView({behavior:"smooth",block:"center"})}><MonitorUp size={18}/> SOCIAL RETURN</button>
          <div className="camera-share-control">
            <button
              className="camera-share-trigger"
              onClick={() => setCameraShareMenuOpen(value => !value)}
              aria-expanded={cameraShareMenuOpen}
              aria-haspopup="menu"
            >
              <Users size={18}/> ADD CAMERA <ChevronDown size={14}/>
            </button>

            {cameraShareMenuOpen && (
              <div className="camera-share-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => {
                  setShowJoin(true);
                  setCameraShareMenuOpen(false);
                }}>
                  <QrCode size={16}/> SHOW QR CODE
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  void shareCameraInvite("copy");
                  setCameraShareMenuOpen(false);
                }}>
                  <Copy size={16}/> COPY CAMERA LINK
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  void shareCameraInvite("text");
                  setCameraShareMenuOpen(false);
                }}>
                  <MessageSquare size={16}/> TEXT INVITE
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  void shareCameraInvite("email");
                  setCameraShareMenuOpen(false);
                }}>
                  <Mail size={16}/> EMAIL INVITE
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  void shareCameraInvite("share");
                  setCameraShareMenuOpen(false);
                }}>
                  <Share2 size={16}/> SHARE...
                </button>
              </div>
            )}
          </div>
          <button
            className={`icon-button director-menu-trigger ${secondaryToolAlert ? "has-alert" : ""}`}
            onClick={() => setDirectorMenuOpen(value => !value)}
            title="Urban Director Studio menu"
            aria-label="Open Urban Director Studio menu"
          >
            <Menu size={20}/>
            {secondaryToolAlert && <i className="director-menu-alert-dot"/>}
          </button>
        </div>
      </header>

      {directorMenuOpen && (
        <>
          <button
            className="director-menu-backdrop"
            type="button"
            aria-label="Close Urban Director Studio menu"
            onClick={() => setDirectorMenuOpen(false)}
          />
          <aside className="director-hamburger-panel" aria-label="Urban Director Studio menu">
            <header>
              <div>
                <span>URBAN DIRECTOR STUDIO</span>
                <strong>DIRECTOR MENU</strong>
              </div>
              <button type="button" onClick={() => setDirectorMenuOpen(false)} aria-label="Close menu">
                <X size={18}/>
              </button>
            </header>

            <div className="director-menu-account">
              <small>SIGNED IN</small>
              <strong>{user?.displayName || user?.email || "URBAN DIRECTOR STUDIO USER"}</strong>
              <span>{String(user?.role || "user").toUpperCase()} • {String(user?.plan || "free").toUpperCase()}</span>
            </div>

            <div className="director-menu-group">
              <span>PRODUCTION TOOLS</span>
              <button type="button" onClick={() => {
                window.dispatchEvent(new CustomEvent("scenepilot:open-intercom"));
                setSecondaryToolAlert(null);
                setDirectorMenuOpen(false);
              }}>
                <RadioTower size={17}/> WALKIE-TALKIE
                {secondaryToolAlert?.type === "intercom" && <b>!</b>}
              </button>
              <button type="button" onClick={() => {
                window.dispatchEvent(new CustomEvent("scenepilot:open-comms"));
                setSecondaryToolAlert(null);
                setDirectorMenuOpen(false);
              }}>
                <MessageSquare size={17}/> CAMERA COMMS
                {secondaryToolAlert?.type === "comms" && <b>!</b>}
              </button>
            </div>

            <div className="director-menu-group">
              <span>SETTINGS & HELP</span>
              <button type="button" onClick={() => window.location.assign("/billing")}>
                <Settings size={17}/> BILLING / SUBSCRIPTION
              </button>
              <button type="button" onClick={() => {
                openSetNames();
                setDirectorMenuOpen(false);
              }}>
                <Settings size={17}/> CAMERA LABELS / SETTINGS
              </button>
              <button type="button" onClick={() => {
                setShowMultiMonitor(true);
                setDirectorMenuOpen(false);
              }}>
                <MonitorUp size={17}/> MULTI-MONITOR / POP-OUT WINDOWS
              </button>
              <button type="button" onClick={() => {
                setShowTips(true);
                setDirectorMenuOpen(false);
              }}>
                <CircleHelp size={17}/> TIPS / HELP
              </button>
              <button type="button" onClick={() => window.location.assign("/support")}>
                <CircleHelp size={17}/> SUPPORT
              </button>
              <button type="button" onClick={() => window.location.assign("/privacy")}>
                <ShieldCheck size={17}/> PRIVACY POLICY
              </button>
            </div>

            {(user?.role === "owner" || user?.role === "admin") && (
              <div className="director-menu-group">
                <span>ADMINISTRATION</span>
                <button type="button" onClick={() => window.location.assign("/admin")}>
                  <ShieldCheck size={17}/> ADMIN
                </button>
                <button type="button" onClick={() => window.location.assign('https://icomputeranything.com/master?view=free-access')}>GIVE FREE ACCESS</button>
              </div>
            )}

            {user?.billingSource === 'master-comp' && <p role="status">Comped — no payment required.</p>}
            {onLogout && (
              <button className="director-menu-logout" type="button" onClick={onLogout}>
                <LogOut size={17}/> LOG OUT
              </button>
            )}

            {onDeleteAccount && (
              <button className="director-menu-delete-account" type="button" onClick={onDeleteAccount}>
                <Trash2 size={17}/> DELETE ACCOUNT
              </button>
            )}
          </aside>
        </>
      )}

      {(!cameraVideoSupported || cameraLinkError) && (
        <div className="director-lock-banner camera-link-error" role="alert">
          <Video size={18}/>
          <div>
            <strong>CAMERA VIDEO CONNECTION</strong>
            <span>{cameraLinkError || "This app environment does not provide live camera video. Open the web Director on this Mac to connect your phone."}</span>
          </div>
          <a href="https://urbandirector.icomputeranything.com/app" target="_blank" rel="noopener noreferrer">OPEN WEB DIRECTOR</a>
        </div>
      )}

      {directorLockMessage && (
        <div className="director-lock-banner">
          <ShieldCheck size={16}/>
          <div>
            <strong>DIRECTOR SESSION LOCKED</strong>
            <span>{directorLockMessage}</span>
          </div>
        </div>
      )}

      <div className="mobile-production-dock" aria-hidden="true"/>
      <div className="director-floating-switcher" aria-label="Quick Program controls">
        <button
          type="button"
          className={`director-floating-standby ${standby ? "active" : ""}`}
          onClick={toggleStandby}
          aria-pressed={standby}
          title={standby ? "Return audience to Program" : "Put Program on standby"}
        >
          {standby ? "PROGRAM" : "STANDBY"}
        </button>
        <button
          type="button"
          className="director-floating-take"
          onClick={take}
          title="Take Preview to Program"
        >
          TAKE
        </button>
      </div>

      <StudioGuideWelcome onOpen={() => setShowTips(true)} />

      {popoutWorkspace.desktop && (
        <div className="uds-multimonitor-shortcut">
          <button type="button" onClick={() => setShowMultiMonitor(v => !v)} aria-expanded={showMultiMonitor} aria-controls="uds-multimonitor-controls">
            <MonitorUp size={16}/> MULTI-MONITOR DESKTOP {popoutWorkspace.windows.length ? `• ${popoutWorkspace.windows.length} OPEN` : ""}
          </button>
        </div>
      )}
      {showMultiMonitor && (
        <section className="uds-multimonitor-panel" id="uds-multimonitor-controls" aria-label="Desktop multi-monitor production workspace">
          <div className="uds-multimonitor-panel-heading">
            <div><span>DESKTOP CONTROL ROOM</span><h2>POP-OUT MONITORS</h2>
              <p>Duplicate any feed into a separate draggable desktop window. Existing camera connections are shared. Window audio is muted.</p>
            </div>
            <button type="button" className="uds-multimonitor-close" aria-label="Hide multi-monitor controls" onClick={() => setShowMultiMonitor(false)}><X size={17}/></button>
          </div>
          {popoutWorkspace.desktop ? (
            <>
              <div className="uds-display-placement">
                <button type="button" onClick={popoutWorkspace.enableScreens}>ENABLE MONITOR PLACEMENT</button>
                {popoutWorkspace.screens.length > 0 && <label>OPEN NEW WINDOWS ON
                  <select value={popoutWorkspace.targetScreen} onChange={event => popoutWorkspace.setTargetScreen(event.target.value)}>
                    <option value="">SAVED POSITION / CURRENT MONITOR</option>
                    {popoutWorkspace.screens.map((screen, index) => <option key={index} value={index}>{`MONITOR ${index + 1} · ${screen.label || "DISPLAY"}`}{screen.isPrimary ? " (PRIMARY)" : ""}</option>)}
                  </select>
                </label>}
                <small>Allow Chrome to place windows on your displays. You can also drag a pop-out's top bar.</small>
              </div>
              <div className="uds-multimonitor-quick">
                {[
                  ["program", "PROGRAM (PGM)"], ["preview", "PREVIEW (PVW)"],
                  ["main", "MAIN CAM"], ["multiview", "ALL 9 CAMERAS"],
                  ["director", "DIRECTOR CAM"], ["screen", "SHARED SCREEN"]
                ].map(([view,title]) => (
                  <PopoutHandle key={view} workspace={popoutWorkspace} view={view}>
                    <MonitorUp size={15}/> {title}
                  </PopoutHandle>
                ))}
              </div>
              <div className="uds-multimonitor-cameras" role="group" aria-label="Open an individual camera in a separate monitor window">
                {Array.from({length:9},(_,i)=>i+1).map(id => (
                  <PopoutHandle key={id} workspace={popoutWorkspace} view={`camera-${id}`}>
                    CAM {String(id).padStart(2,"0")}
                  </PopoutHandle>
                ))}
              </div>
              <div className="uds-multimonitor-actions">
                <button type="button" onClick={() => {popoutWorkspace.save();}}>SAVE MY WINDOW LAYOUT</button>
                <button type="button" onClick={popoutWorkspace.restore}>RESTORE MY WORKSPACE</button>
                <button type="button" onClick={popoutWorkspace.closeAll}>CLOSE ALL POP-OUTS</button>
              </div>
            </>
          ) : (
            <p role="status">Desktop pop-out windows work on compatible Mac/Windows desktop browsers. On iPhone and iPad, use the built-in monitors.</p>
          )}
          <p className="uds-multimonitor-status" role="status">{popoutWorkspace.message || "Drag any opened window by its system title bar to your second or third display. Popup-blocker approval may be required."}</p>
        </section>
      )}

      <main className="workspace">
        <section className="monitor-section">
          {Capacitor.isNativePlatform() && <p role="status" className="native-monitor-note">This TestFlight / mobile app uses built-in monitors. Separate desktop windows and screen sharing are available in Studio on desktop Chrome; running the iPad app on a Mac does not add these browser features.</p>}
          <div className="monitor preview-monitor">
            <div className="monitor-head">
              <span>PREVIEW</span>
              <div className="uds-monitor-head-tools">
                <PopoutHandle workspace={popoutWorkspace} view="preview"><MonitorUp size={14}/> POP OUT</PopoutHandle>
                <strong>PVW</strong>
              </div>
            </div>
            <div
              className={`screen preview-drop-zone ${draggingCamera ? "drag-active" : ""} ${expandedMonitor === "preview" ? "monitor-expanded" : ""}`}
              onDragOver={event => event.preventDefault()}
              onDrop={event => {
                event.preventDefault();
                const rawSource =
                  event.dataTransfer.getData("text/scenepilot-camera") ||
                  draggingCamera;
                const sourceId = rawSource === DIRECTOR_SOURCE || rawSource === SCREEN_SOURCE
                  ? rawSource : Number(rawSource);
                dropCameraOnPreview(sourceId);
                setDraggingCamera(null);
              }}
            >
              {instantReplayMode === "preview" && instantReplayUrl ? (
                <video
                  src={instantReplayUrl}
                  className="composition-video instant-replay-video"
                  controls
                  playsInline
                  preload="auto"
                />
              ) : compositionMode === "nine" ? (
                <div className="composition nine-composition">
                  <div className="nine-main-pane">
                    {renderSource(preview, "preview")}
                    <span className="composition-label">MAIN • {displayNameForCamera(preview)}</span>
                  </div>
                  <div className="nine-side-grid">
                    {cameras
                      .filter(camera => camera.id !== preview)
                      .map(camera => (
                        <div className="nine-mini-pane" key={camera.id}>
                          {renderSource(camera.id, "preview")}
                          <span className="composition-label">
                            {displayNameForCamera(camera.id)}
                          </span>
                        </div>
                      ))}
                  </div>
                </div>
              ) : compositionMode === "split" ? (
                <div className="composition split-composition">
                  <div className="composition-pane">
                    {renderSource(preview, "preview")}
                    <span className="composition-label">{displayNameForCamera(preview)}</span>
                  </div>
                  <div className="composition-pane">
                    {renderSource(secondaryPreview, "preview")}
                    <span className="composition-label">{displayNameForCamera(secondaryPreview)}</span>
                  </div>
                </div>
              ) : compositionMode === "pip" ? (
                <div className="composition pip-composition">
                  <div className="pip-main">
                    {renderSource(preview, "preview")}
                  </div>
                  <div className="pip-window">
                    {renderSource(secondaryPreview, "preview")}
                    <span className="composition-label">{displayNameForCamera(secondaryPreview)}</span>
                  </div>
                </div>
              ) : (
                renderSource(preview, "preview")
              )}
              <span className="source-tag">
                {instantReplayMode === "preview"
                  ? `REPLAY ${instantReplaySeconds}S`
                  : compositionMode === "single"
                    ? displayNameForCamera(preview)
                    : compositionMode === "nine"
                      ? `9-CAM • MAIN ${displayNameForCamera(preview)}`
                      : `${compositionMode.toUpperCase()} • ${displayNameForCamera(preview)} + ${displayNameForCamera(secondaryPreview)}`}
              </span>
              <button
                type="button"
                className="fullscreen"
                onClick={() => setExpandedMonitor(current => current === "preview" ? null : "preview")}
                title={expandedMonitor === "preview" ? "Exit full screen preview" : "Expand preview"}
                aria-label={expandedMonitor === "preview" ? "Exit full screen preview" : "Expand preview"}
              >
                {expandedMonitor === "preview" ? <Minimize2 size={17}/> : <Maximize2 size={17}/>}
              </button>
            </div>
          </div>

          <div className="monitor program-monitor">
            <div className="monitor-head">
              <span>PROGRAM</span>
              <div className="program-head-status">
                <PopoutHandle workspace={popoutWorkspace} view="program"><MonitorUp size={14}/> POP OUT</PopoutHandle>
                <span className={`program-live-status ${standby || (!programComposition.primary && instantReplayMode !== "program") ? "standby" : "live"}`}>
                  <i/> {standby ? "PROGRAM STANDBY" : !programComposition.primary && instantReplayMode !== "program" ? "PROGRAM EMPTY" : "PROGRAM LIVE"}
                </span>
                <strong>PGM</strong>
              </div>
            </div>
            <div
              key={`program-${programTransition.key}`}
              className={`screen program-screen transition-${programTransition.type.toLowerCase()} ${expandedMonitor === "program" ? "monitor-expanded" : ""}`}
              style={{ "--transition-duration": `${programTransition.duration}ms` }}
            >
              {standby ? (
                <div className="program-standby-screen" role="status" aria-label="Program is on standby">
                  <div className="program-standby-grid"/>
                  <div className="program-standby-content">
                    <span className="program-standby-brand">URBAN DIRECTOR STUDIO</span>
                    <i/>
                    <strong>PLEASE STAND BY</strong>
                    <small>Live production will resume shortly</small>
                  </div>
                </div>
              ) : instantReplayMode === "program" && instantReplayUrl ? (
                <video
                  ref={instantReplayVideoRef}
                  src={instantReplayUrl}
                  className="composition-video instant-replay-video"
                  autoPlay
                  playsInline
                  defaultPlaybackRate={instantReplayRate}
                  onLoadedMetadata={event => {
                    event.currentTarget.playbackRate = instantReplayRate;
                    event.currentTarget.defaultPlaybackRate = instantReplayRate;
                    event.currentTarget.preservesPitch = false;
                  }}
                  onPlay={event => {
                    event.currentTarget.playbackRate = instantReplayRate;
                  }}
                  onEnded={returnToLive}
                />
              ) : programComposition.mode === "nine" ? (
                <div className="composition nine-composition">
                  <div className="nine-main-pane">
                    {renderSource(programComposition.primary, "program")}
                    <span className="composition-label">
                      MAIN • {displayNameForCamera(programComposition.primary)}
                    </span>
                  </div>
                  <div className="nine-side-grid">
                    {cameras
                      .filter(camera => camera.id !== programComposition.primary)
                      .map(camera => (
                        <div className="nine-mini-pane" key={camera.id}>
                          {renderSource(camera.id, "program")}
                          <span className="composition-label">
                            {displayNameForCamera(camera.id)}
                          </span>
                        </div>
                      ))}
                  </div>
                </div>
              ) : programComposition.mode === "split" ? (
                <div className="composition split-composition">
                  <div className="composition-pane">
                    {renderSource(programComposition.primary, "program")}
                    <span className="composition-label">{displayNameForCamera(programComposition.primary)}</span>
                  </div>
                  <div className="composition-pane">
                    {renderSource(programComposition.secondary, "program")}
                    <span className="composition-label">{displayNameForCamera(programComposition.secondary)}</span>
                  </div>
                </div>
              ) : programComposition.mode === "pip" ? (
                <div className="composition pip-composition">
                  <div className="pip-main">
                    {renderSource(programComposition.primary, "program")}
                  </div>
                  <div className="pip-window">
                    {renderSource(programComposition.secondary, "program")}
                    <span className="composition-label">{displayNameForCamera(programComposition.secondary)}</span>
                  </div>
                </div>
              ) : (
                renderSource(programComposition.primary, "program")
              )}
              <span className="source-tag">
                {standby
                  ? "HOLD SCREEN • PROGRAM PAUSED"
                  : instantReplayMode === "program"
                  ? `INSTANT REPLAY ${instantReplaySeconds}S`
                  : programComposition.mode === "single"
                    ? displayNameForCamera(programComposition.primary)
                    : programComposition.mode === "nine"
                      ? `9-CAM • MAIN ${displayNameForCamera(programComposition.primary)}`
                      : `${programComposition.mode.toUpperCase()} • ${displayNameForCamera(programComposition.primary)} + ${displayNameForCamera(programComposition.secondary)}`}
              </span>
              <button
                type="button"
                className="fullscreen"
                onClick={() => setExpandedMonitor(current => current === "program" ? null : "program")}
                title={expandedMonitor === "program" ? "Exit full screen program" : "Expand program"}
                aria-label={expandedMonitor === "program" ? "Exit full screen program" : "Expand program"}
              >
                {expandedMonitor === "program" ? <Minimize2 size={17}/> : <Maximize2 size={17}/>}
              </button>
            </div>
          </div>
        </section>

        <div className="mobile-workspace-tools"><span>Production tools</span><button type="button" onClick={collapseProductionTools}>Collapse all</button></div>
        <section className={`camera-bank ${mobilePanels.sources ? "" : "mobile-panel-collapsed"}`}>
          <div className="section-title">
            <div><span>SOURCES</span><strong>CAMERA MULTIVIEW</strong></div>
            <div className="section-title-actions">
              <span>{
                cameras.filter(c =>
                  c.status !== "OFFLINE" ||
                  Boolean(cameraForSlot(c.id))
                ).length
              } / 9 JOINED · {wirelessCameras.filter(camera => cameraVideoStatus(camera, remoteStreams[camera.socketId]) === "VIDEO READY").length} VIDEO</span>
              {popoutWorkspace.desktop && <button type="button" className="set-names-button"
                title="Open all nine cameras in a separate desktop window" onClick={() => popoutWorkspace.open("multiview")}>
                <MonitorUp size={14}/> POP OUT 9-CAM
              </button>}
              <button className="set-names-button" onClick={openSetNames}>
                <Type size={14}/> SET NAMES
              </button>
              <button
                type="button"
                className="mobile-section-toggle"
                onClick={() => toggleMobilePanel("sources")}
                aria-expanded={mobilePanels.sources}
              >
                {mobilePanels.sources ? "HIDE" : "SHOW"}
              </button>
            </div>
          </div>

          <div className="camera-grid">
            {cameras.map(cam => (
              <button
                key={cam.id}
                draggable={Boolean(cameraForSlot(cam.id) || demoStills[cam.id])}
                onDragStart={event => {
                  if (!cameraForSlot(cam.id) && !demoStills[cam.id]) return;
                  setDraggingCamera(cam.id);
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData(
                    "text/scenepilot-camera",
                    String(cam.id)
                  );
                }}
                onDragEnd={() => setDraggingCamera(null)}
                disabled={
                  cam.status === "OFFLINE" &&
                  !cameraForSlot(cam.id) && !demoStills[cam.id]
                }
                onClick={() => {
                  setPreview(cam.id);
                  setPreviewDirty(true);
                }}
                onDoubleClick={() => { if (popoutWorkspace.desktop) popoutWorkspace.open(`camera-${cam.id}`); }}
                title={popoutWorkspace.desktop ? "Click to Preview; double-click to pop out on another monitor" : "Click to Preview"}
                className={`camera-tile
                  ${isProgramSlot(cam.id) && cameraForSlot(cam.id) ? "is-program" : ""}
                  ${cam.id === preview ? "is-preview" : ""}
                  ${cam.status === "OFFLINE" && !cameraForSlot(cam.id) && !demoStills[cam.id] ? "offline" : ""}`}
              >
                <div className="tile-feed">
                  {streamForSlot(cam.id) ? (
                    <LiveStreamVideo stream={streamForSlot(cam.id)}/>
                  ) : demoStills[cam.id] ? (
                    <img className="demo-still-image" src={demoStills[cam.id].url} alt={"Demo still for CAM " + cam.id}/>
                  ) : (
                    <>
                      <Camera size={27}/>
                      <span>CAM {String(cam.id).padStart(2,"0")}</span>
                    </>
                  )}
                </div>

                <div className="tile-meta">
                  <strong>{displayNameForCamera(cam.id)}</strong>
                  {cameraForSlot(cam.id) && <span className={`camera-video-status ${cameraVideoStatus(cameraForSlot(cam.id), streamForSlot(cam.id)) === "VIDEO READY" ? "ready" : "pending"}`}>{cameraVideoStatus(cameraForSlot(cam.id), streamForSlot(cam.id))}</span>}
                  {(cameraForSlot(cam.id) || demoStills[cam.id]) && (
                    <span className="drag-hint">{demoStills[cam.id] && !cameraForSlot(cam.id) ? "DEMO STILL • NOT LIVE" : "DRAG TO PREVIEW OR MAIN CAM"}</span>
                  )}
                  <div>
                    <span title="Camera operator network telemetry when the phone/browser shares it">
                      <Wifi size={12}/>
                      {networkLabelForCamera(cameraForSlot(cam.id))}
                    </span>
                    <span title="Battery telemetry is shown only after operator consent and when the browser exposes it">
                      <BatteryFull size={13}/>
                      {batteryLabelForCamera(cameraForSlot(cam.id))}
                    </span>
                  </div>
                </div>

                {isProgramSlot(cam.id) && cameraForSlot(cam.id) && <span className="bus-label pgm">PGM</span>}
                {cam.id === preview && <span className="bus-label pvw">PVW</span>}
              </button>
            ))}
          </div>

          <div className="demo-stills-panel">
            <div className="demo-stills-copy">
              <strong>9-CAMERA DEMO FILL</strong>
              <small>Fill offline camera slots with uploaded original or AI-generated stills. These are for demos and screenshots, not actual live cameras.</small>
            </div>
            <label>CAM SLOT
              <select value={demoSlotId} onChange={event => setDemoSlotId(Number(event.target.value))}>
                {cameras.map(cam => <option key={cam.id} value={cam.id}>CAM {String(cam.id).padStart(2, "0")}</option>)}
              </select>
            </label>
            <label className="demo-file-select">ADD STILL
              <input type="file" accept="image/jpeg,image/png,image/webp" onChange={loadDemoStill}/>
            </label>
            <button type="button" onClick={previewDemoStill} disabled={!demoStills[demoSlotId]}>9-CAM PREVIEW</button>
            <button type="button" onClick={clearDemoStill} disabled={!demoStills[demoSlotId]}>REMOVE</button>
            {demoStatus && <span className="demo-stills-status" role="status">{demoStatus}</span>}
          </div>
          <div className="source-feature-row">
          <div className="director-camera-panel">
            <div className="director-camera-copy">
              <span>LOCAL SOURCE</span>
              <strong>DIRECTOR CAM</strong>
              <small>
                Use the Director device front or rear camera as a production source.
                It stays separate from the nine remote camera slots.
              </small>

              <div className="director-camera-actions">
                {!directorStream ? (
                  <button onClick={enableDirectorCamera}>
                    <Camera size={15}/> ENABLE SELFIE CAM
                  </button>
                ) : (
                  <>
                    <button onClick={putDirectorInPreview}>
                      <MonitorUp size={15}/> PREVIEW
                    </button>
                    <button type="button" onClick={() => dropCameraOnMain(DIRECTOR_SOURCE)} aria-label="Set Director selfie camera as Main Cam">
                      <Camera size={15}/> SET MAIN
                    </button>
                    <button onClick={putDirectorInPip}>
                      <PictureInPicture2 size={15}/> ADD AS PiP
                    </button>
                    <button onClick={switchDirectorCamera}>
                      <RefreshCw size={15}/> SWITCH CAMERA
                    </button>
                    <button className="director-camera-stop" onClick={stopDirectorCamera}>
                      <PhoneOff size={15}/> TURN OFF
                    </button>
                  </>
                )}
              </div>

              <span className={`director-camera-status ${directorStream ? "ready" : ""}`}>
                <i/> {directorCameraStatus}
              </span>
            </div>

            <div
              className={`director-camera-feed ${directorStream ? "draggable" : ""} ${directorFacingMode === "environment" ? "rear-camera" : "front-camera"}`}
              draggable={Boolean(directorStream)}
              onDragStart={event => {
                if (!directorStream) return;
                setDraggingCamera(DIRECTOR_SOURCE);
                event.dataTransfer.effectAllowed = "copy";
                event.dataTransfer.setData("text/scenepilot-camera", DIRECTOR_SOURCE);
              }}
              onDragEnd={() => setDraggingCamera(null)}
              onClick={() => {
                if (directorStream) putDirectorInPreview();
              }}
              title={directorStream ? "Drag to Preview or tap to preview" : "Enable Director Cam first"}
            >
              {directorStream ? (
                <LiveStreamVideo stream={directorStream}/>
              ) : (
                <div className="director-camera-placeholder">
                  <Camera size={27}/>
                  <strong>SELFIE CAMERA OFF</strong>
                  <span>Enable when the Director wants to join the production.</span>
                </div>
              )}

              {directorStream && (
                <>
                  <span className="director-camera-label">
                    DIRECTOR CAM • {directorFacingMode === "environment" ? "REAR" : "FRONT"}
                  </span>
                  <span className="director-camera-drag">DRAG TO PREVIEW OR MAIN</span>
                </>
              )}

              {isProgramSlot(DIRECTOR_SOURCE) && directorStream && (
                <span className="home-live-badge"><i/> LIVE</span>
              )}
            </div>
          </div>

          <div
            className={`main-camera-home ${draggingCamera ? "drag-active" : ""}`}
            onDragOver={event => {
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
            }}
            onDrop={event => {
              event.preventDefault();
              const rawSource =
                event.dataTransfer.getData("text/scenepilot-camera") ||
                draggingCamera;
              const sourceId = rawSource === DIRECTOR_SOURCE || rawSource === SCREEN_SOURCE
                  ? rawSource : Number(rawSource);

              dropCameraOnMain(sourceId);
              setDraggingCamera(null);
            }}
          >
            <div className="main-camera-home-copy">
              <span>HOME SHOT</span>
              <strong>MAIN CAM</strong>
              <PopoutHandle workspace={popoutWorkspace} view="main">POP OUT</PopoutHandle>
              <small>Drag a connected camera here, or tap below to set Main Cam. TAKE returns to the selected source.</small>
              <select
                className="main-camera-source-select"
                aria-label="Choose Main Cam source"
                value={mainCamera === DIRECTOR_SOURCE
                  ? (directorStream ? DIRECTOR_SOURCE : "")
                  : mainCamera === SCREEN_SOURCE ? (screenStream ? SCREEN_SOURCE : "")
                  : (cameraForSlot(mainCamera) ? String(mainCamera) : "")}
                onChange={event => {
                  if (event.target.value) dropCameraOnMain(event.target.value);
                }}
              >
                <option value="">TAP TO CHOOSE MAIN CAM</option>
                {cameras.filter(cam => cameraForSlot(cam.id) || demoStills[cam.id]).map(cam => (
                  <option key={cam.id} value={String(cam.id)}>
                    {displayNameForCamera(cam.id)} · CAM {String(cam.id).padStart(2, "0")}
                  </option>
                ))}
                {directorStream && <option value={DIRECTOR_SOURCE}>DIRECTOR SELFIE CAM</option>}
                {screenStream && <option value={SCREEN_SOURCE}>SCREEN / WINDOW CAPTURE</option>}
              </select>
            </div>
            <div className="main-camera-home-feed">
              {streamForSlot(mainCamera) ? (
                <LiveStreamVideo stream={streamForSlot(mainCamera)}/>
              ) : (
                <div className="main-camera-placeholder">
                  <Camera size={24}/>
                  <span>
                    {mainCamera === DIRECTOR_SOURCE
                      ? "WAITING FOR DIRECTOR CAM"
                      : mainCamera ? `WAITING FOR CAM ${String(mainCamera).padStart(2, "0")}` : "NO MAIN CAM SELECTED"}
                  </span>
                </div>
              )}
              <span className="main-camera-name">
                {mainCamera === DIRECTOR_SOURCE
                  ? "DIRECTOR CAM • LOCAL SOURCE"
                  : mainCamera ? `${displayNameForCamera(mainCamera)} • CAM ${String(mainCamera).padStart(2, "0")}` : "CHOOSE MAIN CAM"}
              </span>
              {isProgramSlot(mainCamera) && (
                <span className="home-live-badge"><i/> HOME LIVE</span>
              )}
            </div>
          </div>
          </div>
          <div className="external-source-panel">
            <div className="external-source-copy">
              <span>EXTERNAL VIDEO SOURCE</span>
              <strong>SHARE SCREEN / WINDOW</strong>
              <small>Share an authorized live news feed, browser window, or application without interrupting connected cameras. The operator previews it before TAKE. Support depends on the browser and device.</small>
            </div>
            <div className="external-source-actions">
              {!screenStream ? (
                <button type="button" onClick={()=>startScreenShare(false)}><MonitorUp size={15}/> SELECT SCREEN / WINDOW</button>
              ) : (
                <>
                  <button type="button" onClick={putScreenInPreview}><MonitorUp size={15}/> PREVIEW</button>
                  <button type="button" onClick={putScreenInPip}><PictureInPicture2 size={15}/> ADD AS PiP</button>
                  <button type="button" onClick={() => dropCameraOnMain(SCREEN_SOURCE)}>SET MAIN</button>
                  <button type="button" onClick={stopScreenShare}>STOP SHARING</button>
                </>
              )}
            </div>
            <span role="status" className="external-source-status">{screenShareStatus}</span>
            {screenStream && <div className="external-source-preview"><LiveStreamVideo stream={screenStream}/></div>}
          </div>
          <div id="social-return-panel" className="external-source-panel social-return-panel">
            <div className="external-source-copy"><span>SOCIAL RETURN</span><strong>PLATFORM MONITOR / GUEST SOURCE</strong><small>Use an independent, authorized guest window or tab. Never capture your own outgoing live broadcast for rebroadcast; that creates feedback. This is window capture, not a direct social-platform guest API.</small></div>
            <div className="social-return-options">
              <label>Platform<select value={socialPlatform} onChange={e=>setSocialPlatform(e.target.value)}>{["TikTok","Instagram","Facebook","YouTube","Twitch","Other"].map(p=><option key={p}>{p}</option>)}</select></label>
              <label><input type="checkbox" checked={socialConfirmed} onChange={e=>setSocialConfirmed(e.target.checked)}/> I have permission to capture an independent guest feed, not our outgoing program.</label>
            </div>
            <div className="external-source-actions">
              <button type="button" disabled={!socialConfirmed} onClick={()=>startScreenShare(true)}><MonitorUp size={15}/> CAPTURE GUEST WINDOW</button>
              <button type="button" disabled={!screenStream||!socialReturn} onClick={putScreenInPreview}>PREVIEW</button>
              <button type="button" disabled={!screenStream||!socialReturn} onClick={putScreenInPip}>ADD AS PiP</button>
              <button type="button" disabled={!screenStream||!socialReturn} onClick={stopScreenShare}>STOP RETURN</button>
            </div>
            <span className="external-source-status" role="status">{screenShareStatus}</span>
            {socialReturn&&screenStream&&<div className="external-source-preview"><LiveStreamVideo stream={screenStream}/></div>}
          </div>
        </section>

        <Soundboard key={user?.id || user?.email || "local"} account={String(user?.id || user?.email || "local")} onStream={setSoundboardStream}
          microphoneStream={directorStream} preferredMicrophone={selectedAudioDevice}
          expanded={mobilePanels.soundboard} onToggle={() => toggleMobilePanel("soundboard")} standby={standby}/>

        <section className="control-deck">
          <div className={`transition-panel ${mobilePanels.transition ? "" : "mobile-panel-collapsed"}`}>
            <button type="button" className="panel-label mobile-panel-head" onClick={() => toggleMobilePanel("transition")} aria-expanded={mobilePanels.transition}>
              <span>TRANSITION</span><span className="mobile-collapse-indicator">{mobilePanels.transition ? "HIDE" : "SHOW"}</span>
            </button>
            <div className="transition-types">
              {["CUT","DISSOLVE","FADE"].map(type => (
                <button
                  key={type}
                  onClick={() => setTransition(type)}
                  className={transition === type ? "active" : ""}
                >
                  {type}
                </button>
              ))}
            </div>

            <div className="duration">
              <span>DURATION</span>
              {[250,500,1000].map(ms => (
                <button
                  key={ms}
                  className={duration === ms ? "active" : ""}
                  onClick={() => setDuration(ms)}
                >
                  {ms === 1000 ? "1.0s" : `${ms/1000}s`}
                </button>
              ))}
            </div>

            <div className="take-standby-row">
              <button className="take-button" onClick={take}>
                <span>TAKE</span>
                <small>{transition} • {duration}ms</small>
              </button>

              <button
                type="button"
                className={`standby-button ${standby ? "active" : ""}`}
                onClick={toggleStandby}
              >
                <span>{standby ? "RETURN TO PROGRAM" : "STANDBY / HOLD"}</span>
                <small>{standby ? "Audience returns live" : "Keep stream live • mute program"}</small>
              </button>
            </div>
          </div>

          <div className={`audio-panel ${mobilePanels.audio ? "" : "mobile-panel-collapsed"}`}>
            <button type="button" className="panel-label mobile-panel-head" onClick={() => toggleMobilePanel("audio")} aria-expanded={mobilePanels.audio}>
              <span>MASTER AUDIO</span><span className="mobile-collapse-indicator">{mobilePanels.audio ? "HIDE" : "SHOW"}</span>
            </button>

            <label className="audio-master-select">
              <span>SOURCE</span>
              <select
                value={masterAudioSource}
                onChange={event => setMasterAudioSource(event.target.value)}
              >
                <option value="mix">MIX ALL UNMUTED MICS</option>
                <option value="follow">FOLLOW PROGRAM CAMERA</option>
                {directorStream && (
                  <option value={DIRECTOR_SOURCE}>DIRECTOR CAM — LOCAL MIC</option>
                )}
                {screenStream?.getAudioTracks?.().length > 0 && (
                  <option value={SCREEN_SOURCE}>SHARED WINDOW — SOURCE AUDIO</option>
                )}
                {wirelessCameras.map(camera => (
                  <option key={camera.socketId} value={camera.socketId}>
                    CAM {String(camera.slotId || "?").padStart(2, "0")} — {displayNameForCamera(camera.slotId)}
                  </option>
                ))}
              </select>
            </label>

            <div className="phone-mixer">
              {directorStream && (() => {
                const channel = cameraAudio[DIRECTOR_SOURCE] || {
                  volume: 1,
                  muted: true,
                  solo: false
                };
                const volume = effectiveDirectorVolume();

                return (
                  <div className="phone-mixer-channel director-audio-channel">
                    <div className="phone-mixer-head">
                      <strong>DIRECTOR CAM</strong>
                      <span>LOCAL MIC • MONITOR MUTED</span>
                    </div>

                    <input
                      className="phone-fader"
                      type="range"
                      min="0"
                      max="1"
                      step="0.01"
                      value={channel.volume}
                      onChange={event => {
                        updateCameraAudio(DIRECTOR_SOURCE, {
                          volume: Number(event.target.value)
                        });
                      }}
                    />

                    <div className="phone-mixer-actions">
                      <button
                        className={channel.muted ? "active" : ""}
                        onClick={() =>
                          updateCameraAudio(DIRECTOR_SOURCE, {
                            muted: !channel.muted
                          })
                        }
                      >
                        MUTE
                      </button>
                      <button
                        className={channel.solo ? "active" : ""}
                        onClick={() =>
                          updateCameraAudio(DIRECTOR_SOURCE, {
                            solo: !channel.solo
                          })
                        }
                      >
                        SOLO
                      </button>
                      <span>
                        {Math.round(Number(channel.volume || 0) * 100)}%
                        {volume === 0 ? " • OFF" : ""}
                      </span>
                    </div>
                  </div>
                );
              })()}

              {screenStream?.getAudioTracks?.().length > 0 && (() => {
                const channel = cameraAudio[SCREEN_SOURCE] || { volume: 1, muted: true, solo: false };
                const selectedByMaster =
                  masterAudioSource === "mix" || masterAudioSource === SCREEN_SOURCE ||
                  (masterAudioSource === "follow" && followingProgramAudioId === SCREEN_SOURCE);
                const volume = selectedByMaster && (!anySolo || channel.solo) && !channel.muted
                  ? Math.max(0, Math.min(1, Number(channel.volume) || 0)) : 0;
                return (
                  <div className="phone-mixer-channel">
                    <div className="phone-mixer-head">
                      <strong>SCREEN / WINDOW AUDIO</strong>
                      <span>SOURCE AUDIO • LOCAL MONITOR MUTED</span>
                    </div>
                    <input className="phone-fader" type="range" min="0" max="1" step="0.01"
                      aria-label="Screen capture audio level"
                      value={channel.volume}
                      onChange={event => updateCameraAudio(SCREEN_SOURCE, { volume: Number(event.target.value) })}/>
                    <div className="phone-mixer-actions">
                      <button className={channel.muted ? "active" : ""}
                        onClick={() => updateCameraAudio(SCREEN_SOURCE, { muted: !channel.muted })}>MUTE</button>
                      <button className={channel.solo ? "active" : ""}
                        onClick={() => updateCameraAudio(SCREEN_SOURCE, { solo: !channel.solo })}>SOLO</button>
                      <span>{Math.round(Number(channel.volume || 0) * 100)}%{volume === 0 ? " • OFF" : ""}</span>
                    </div>
                  </div>
                );
              })()}

              {wirelessCameras.length ? wirelessCameras.map(camera => {
                const channel = cameraAudio[camera.socketId] || {
                  volume: 1,
                  muted: true,
                  solo: false
                };
                const stream = remoteStreams[camera.socketId];
                const volume = effectiveCameraVolume(camera);

                return (
                  <div className="phone-mixer-channel" key={camera.socketId}>
                    <audio
                      autoPlay
                      playsInline
                      ref={el => {
                        if (!el) {
                          delete audioElements.current[camera.socketId];
                          return;
                        }
                        audioElements.current[camera.socketId] = el;
                        if (stream && el.srcObject !== stream) {
                          el.srcObject = stream;
                          el.play?.().catch(() => {});
                        }
                        el.volume = volume;
                        el.muted = volume === 0;
                      }}
                    />

                    <div className="phone-mixer-head">
                      <strong>{displayNameForCamera(camera.slotId)}</strong>
                      <span>CAM {String(camera.slotId || "?").padStart(2, "0")}</span>
                    </div>

                    <input
                      className="phone-fader"
                      type="range"
                      min="0"
                      max="1"
                      step="0.01"
                      value={channel.volume}
                      onChange={event => {
                        const nextVolume = Number(event.target.value);
                        updateCameraAudio(camera.socketId, { volume: nextVolume });
                        const el = audioElements.current[camera.socketId];
                        if (el) {
                          el.volume = nextVolume;
                          el.muted = Boolean(channel.muted);
                        }
                      }}
                    />

                    <div className="phone-mixer-actions">
                      <button
                        className={channel.muted ? "active" : ""}
                        onClick={() => updateCameraAudio(camera.socketId, { muted: !channel.muted })}
                      >
                        MUTE
                      </button>
                      <button
                        className={channel.solo ? "active" : ""}
                        onClick={() => updateCameraAudio(camera.socketId, { solo: !channel.solo })}
                      >
                        SOLO
                      </button>
                      <span>{Math.round(Number(channel.volume || 0) * 100)}%</span>
                    </div>
                  </div>
                );
              }) : !directorStream ? (
                <div className="phone-mixer-empty">
                  Connect a phone, enable Director Cam, or share a window with audio to expose a microphone channel.
                </div>
              ) : null}
            </div>

            <div className="audio-footer">
              <span><Volume2 size={15}/> LIVE AUDIO MIXER • {programAudioStatus}</span>
              <span>{wirelessCameras.length + (directorStream ? 1 : 0) + (screenStream?.getAudioTracks?.().length ? 1 : 0)} CH</span>
            </div>
          </div>

          <div className={`remote-camera-control-panel ${mobilePanels.remoteCamera ? "" : "mobile-panel-collapsed"}`}>
            <button type="button" className="panel-label mobile-panel-head" onClick={() => toggleMobilePanel("remoteCamera")} aria-expanded={mobilePanels.remoteCamera}>
              <span>REMOTE CAMERA CONTROL</span><span className="mobile-collapse-indicator">{mobilePanels.remoteCamera ? "HIDE" : "SHOW"}</span>
            </button>
            <div className="remote-camera-control-head">
              <strong>SELECT CAMERA</strong>
              <span>TAP A CAMERA FOR LARGE CONTROLS</span>
            </div>

            <div className="remote-camera-control-grid remote-camera-selector-grid">
              {wirelessCameras.length ? wirelessCameras.map(camera => (
                <button
                  type="button"
                  className="remote-camera-select-card"
                  key={camera.socketId}
                  onClick={() => setSelectedRemoteCameraId(camera.socketId)}
                >
                  <span className="remote-camera-select-copy">
                    <strong>{displayNameForCamera(camera.slotId)}</strong>
                    <small>CAM {String(camera.slotId || "?").padStart(2, "0")}</small>
                  </span>
                  <span className="remote-camera-select-action">OPEN CONTROLS</span>
                </button>
              )) : (
                <div className="remote-camera-control-empty">
                  Connect a wireless camera to expose director controls.
                </div>
              )}
            </div>

            {selectedRemoteCameraId && (() => {
              const camera = wirelessCameras.find(
                item => item.socketId === selectedRemoteCameraId
              );

              if (!camera) return null;

              return (
                <div
                  className="remote-camera-control-popout"
                  role="dialog"
                  aria-label={`Remote controls for ${displayNameForCamera(camera.slotId)}`}
                >
                  <div className="remote-camera-popout-head">
                    <div>
                      <span>REMOTE CAMERA</span>
                      <strong>{displayNameForCamera(camera.slotId)}</strong>
                      <small>CAM {String(camera.slotId || "?").padStart(2, "0")}</small>
                    </div>
                    <button
                      type="button"
                      className="remote-camera-popout-close"
                      onClick={() => setSelectedRemoteCameraId(null)}
                      aria-label="Close remote camera controls"
                    >
                      <X size={20}/>
                    </button>
                  </div>

                  <div className="remote-camera-popout-controls">
                    <button
                      type="button"
                      onPointerDown={event => {
                        event.preventDefault();
                        event.currentTarget.setPointerCapture?.(event.pointerId);
                        sendDirectorZoom(camera, "start", -1);
                      }}
                      onPointerUp={() => sendDirectorZoom(camera, "stop")}
                      onPointerCancel={() => sendDirectorZoom(camera, "stop")}
                      onPointerLeave={() => sendDirectorZoom(camera, "stop")}
                    >
                      <ZoomOut size={24}/>
                      <strong>ZOOM OUT</strong>
                      <span>HOLD</span>
                    </button>

                    <button
                      type="button"
                      onPointerDown={event => {
                        event.preventDefault();
                        event.currentTarget.setPointerCapture?.(event.pointerId);
                        sendDirectorZoom(camera, "start", 1);
                      }}
                      onPointerUp={() => sendDirectorZoom(camera, "stop")}
                      onPointerCancel={() => sendDirectorZoom(camera, "stop")}
                      onPointerLeave={() => sendDirectorZoom(camera, "stop")}
                    >
                      <ZoomIn size={24}/>
                      <strong>ZOOM IN</strong>
                      <span>HOLD</span>
                    </button>

                    <button
                      type="button"
                      className={remoteTorchState[camera.socketId] ? "light-active" : ""}
                      onClick={() => sendDirectorTorch(camera)}
                    >
                      <Flashlight size={24}/>
                      <strong>{remoteTorchState[camera.socketId] ? "LIGHT ON" : "LIGHT"}</strong>
                      <span>TOGGLE</span>
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>

          <div className={`production-tools ${mobilePanels.layout ? "" : "mobile-panel-collapsed"}`}>
            <button type="button" className="panel-label mobile-panel-head" onClick={() => toggleMobilePanel("layout")} aria-expanded={mobilePanels.layout}>
              <span>LIVE LAYOUT</span><span className="mobile-collapse-indicator">{mobilePanels.layout ? "HIDE" : "SHOW"}</span>
            </button>

            <div className="layout-mode-grid">
              <button
                className={compositionMode === "single" ? "active" : ""}
                onClick={() => chooseCompositionMode("single")}
              >
                <MonitorUp size={18}/><span>SINGLE</span>
              </button>

              <button
                className={compositionMode === "split" ? "active" : ""}
                onClick={() => chooseCompositionMode("split")}
              >
                <Layers size={18}/><span>SPLIT</span>
              </button>

              <button
                className={compositionMode === "pip" ? "active" : ""}
                onClick={() => chooseCompositionMode("pip")}
              >
                <PictureInPicture2 size={18}/><span>PiP</span>
              </button>

              <button
                className={compositionMode === "nine" ? "active" : ""}
                onClick={() => chooseCompositionMode("nine")}
              >
                <Users size={18}/><span>9-CAM</span>
              </button>
            </div>

            {compositionMode !== "single" && compositionMode !== "nine" && (
              <div className="secondary-source-picker">
                <label>SECOND CAMERA</label>
                <select
                  value={secondaryPreview ?? ""}
                  onChange={event => {
                    const value = event.target.value;
                    setSecondaryPreview(
                      value === DIRECTOR_SOURCE ? DIRECTOR_SOURCE : value ? Number(value) : null
                    );
                    setPreviewDirty(true);
                  }}
                >
                  <option value="">CHOOSE SECOND CAMERA</option>
                  {cameras.map(camera => (
                    <option key={camera.id} value={camera.id}>
                      CAM {String(camera.id).padStart(2,"0")} • {displayNameForCamera(camera.id)}
                    </option>
                  ))}
                  {directorStream && (
                    <option value={DIRECTOR_SOURCE}>DIRECTOR CAM • LOCAL SELFIE</option>
                  )}
                </select>
              </div>
            )}
          </div>

          <div className={`record-panel ${mobilePanels.recording ? "" : "mobile-panel-collapsed"}`}>
            <button type="button" className="panel-label mobile-panel-head" onClick={() => toggleMobilePanel("recording")} aria-expanded={mobilePanels.recording}>
              <span>{isOwner ? "OWNER RECORDING" : "RAW / ISO RECORDING"}</span>
              <span className="mobile-collapse-indicator">{mobilePanels.recording ? "HIDE" : "SHOW"}</span>
            </button>

            {isOwner ? (
              <div className="record-mode-grid" role="group" aria-label="Owner recording mode">
                <button
                  type="button"
                  className={recordMode === "program" ? "active" : ""}
                  disabled={recording}
                  onClick={() => setRecordMode("program")}
                >
                  <strong>PROGRAM</strong>
                </button>
                <button
                  type="button"
                  className={recordMode === "iso" ? "active" : ""}
                  disabled={recording}
                  onClick={() => setRecordMode("iso")}
                >
                  <strong>ISO</strong>
                </button>
                <button
                  type="button"
                  className={recordMode === "both" ? "active" : ""}
                  disabled={recording}
                  onClick={() => setRecordMode("both")}
                >
                  <strong>BOTH</strong>
                </button>
              </div>
            ) : (
              <div className="customer-raw-recording">
                <div>
                  <Film size={18}/>
                  <strong>ALL CAMERAS / ISO</strong>
                </div>
                <small>
                  Records each connected camera as a separate raw file. Director Cam is included
                  when enabled. These source files belong to you and can be downloaded.
                </small>
              </div>
            )}

            <button
              className={`record-button ${recording ? "recording" : ""}`}
              onClick={toggleProductionRecording}
            >
              <Circle size={19} fill="currentColor"/>
              {recording
                ? "STOP & SAVE RECORDING"
                : isOwner
                  ? "START RECORDING"
                  : "START RAW / ISO RECORDING"}
            </button>

            <div className="record-status-line">
              <i className={recording ? "live" : ""}/>
              <strong>{recordStatus}</strong>
            </div>

            <div
              className={`record-capacity-notice ${recordingBufferLevel}`}
              aria-live="polite"
            >
              <div className="record-capacity-title">
                <div>
                  <Save size={16}/>
                  <strong>ACTIVE RECORDING BUFFER</strong>
                </div>
                <span>{formatRecordingBytes(recordBufferedBytes)}</span>
              </div>

              <small>
                {recordingBufferLevel === "critical"
                  ? "Large active recording detected. Stop & Save now, confirm the files are saved, then start a fresh recording segment to release the current recording buffer."
                  : recordingBufferLevel === "warning"
                    ? "This recording is getting large. For long events, save in shorter segments so the device does not have to hold one huge recording in memory."
                    : recording
                      ? "Recording data is temporarily buffered on this device until you Stop & Save."
                      : "For long productions, record in segments and keep enough free device storage for the finished files."}
              </small>

              <details>
                <summary>How to free space and keep recording</summary>
                <ul>
                  <li>Stop & Save periodically, then begin a fresh recording segment.</li>
                  <li>Confirm finished files are saved before removing anything.</li>
                  <li>Move completed videos to Files, Photos, cloud storage, or an external drive, then delete old local copies.</li>
                  <li>When storage is tight, avoid recording camera feeds you do not need. Owner mode can use PROGRAM or ISO instead of BOTH.</li>
                  <li>Local / ISO recording does not use your monthly hosted streaming minutes.</li>
                </ul>
              </details>
            </div>

            <div className="output-data">
              {isOwner ? (
                <>
                  <span>{recordMode === "program" ? "PROGRAM" : recordMode === "iso" ? "ISO" : "PROGRAM + ISO"}</span>
                  <span>OWNER • UNRESTRICTED</span>
                </>
              ) : (
                <>
                  <span>RAW SOURCE TRACKS</span>
                  <span>DOWNLOADABLE • CUSTOMER OWNED</span>
                </>
              )}
            </div>

            {isOwner && (
              <div className={`program-master-policy ${isOwner ? "owner" : ""}`}>
                <div>
                  <strong>{isOwner ? "ICA OWNER PROGRAM MASTER" : "FINISHED PROGRAM MASTER"}</strong>
                  <small>
                    {isOwner
                      ? pendingProgramMaster ? "Owner Program ready: download, keep, publish, or delete." : "Record PROGRAM or BOTH, then Stop & Save to enable publishing."
                      : "This composed production is not downloadable. Raw ISO camera files remain yours to download."}
                  </small>
                </div>
                <div className="program-master-actions">
                  {isOwner && (
                    <button
                      type="button"
                      className="program-download"
                      onClick={downloadPendingProgramMaster}
                      disabled={!pendingProgramMaster || pendingProgramMaster.status === "uploading"}
                    >
                      DOWNLOAD MASTER
                    </button>
                  )}
                  <button
                    type="button"
                    className="program-delete"
                    onClick={deletePendingProgramMaster}
                    disabled={!pendingProgramMaster || pendingProgramMaster.status === "uploading"}
                  >
                    DELETE PROGRAM
                  </button>
                  <button
                    type="button"
                    className="program-publish"
                    onClick={publishPendingProgramMaster}
                    disabled={recording || !pendingProgramMaster || ["uploading", "submitted", "published"].includes(pendingProgramMaster.status)}
                  >
                    {pendingProgramMaster?.status === "uploading"
                      ? "UPLOADING TO DC LIVE…"
                      : pendingProgramMaster?.status === "published"
                        ? "PUBLISHED ON DC LIVE"
                        : pendingProgramMaster?.status === "submitted"
                        ? "PENDING REVIEW"
                        : "PUBLISH TO DC LIVE"}
                  </button>
                </div>
              </div>
            )}

            <p className="record-help">
              {isOwner
                ? "Owner controls: Program, ISO, or Both. No customer recording restrictions apply."
                : "This recorder is for your raw camera sources only. Each connected camera is saved separately for download and editing. Finished Program masters are handled by Urban Director Studio's protected Program workflow, not by this local recorder."}
            </p>
          </div>

          <div className={`instant-replay-panel ${mobilePanels.replay ? "" : "mobile-panel-collapsed"}`}>
            <button type="button" className="panel-label mobile-panel-head" onClick={() => toggleMobilePanel("replay")} aria-expanded={mobilePanels.replay}>
              <span>INSTANT REPLAY</span><span className="mobile-collapse-indicator">{mobilePanels.replay ? "HIDE" : "SHOW"}</span>
            </button>

            <div className="instant-replay-status">
              <i/>
              <span>{instantReplayStatus}</span>
            </div>

            <div className="instant-replay-presets">
              {[10,20,30].map(seconds => (
                <button
                  key={seconds}
                  onClick={() => buildInstantReplay(seconds)}
                >
                  REPLAY {seconds}s
                </button>
              ))}
            </div>

            <div className="instant-replay-speed" role="group" aria-label="Replay speed">
              {[0.25, 0.5, 1].map(rate => (
                <button
                  key={rate}
                  type="button"
                  className={instantReplayRate === rate ? "active" : ""}
                  onClick={() => setReplaySpeed(rate)}
                  disabled={!instantReplayUrl}
                >
                  {rate === 1 ? "NORMAL" : `${rate}X SLOW MO`}
                </button>
              ))}
            </div>

            <div className="instant-replay-actions">
              <button
                className="replay-live-button"
                onClick={playInstantReplay}
                disabled={!instantReplayUrl}
              >
                <Play size={16}/> PLAY REPLAY
              </button>

              <button
                onClick={returnToLive}
                disabled={instantReplayMode === "live"}
              >
                RETURN LIVE
              </button>
            </div>
          </div>
        </section>

        <Suspense fallback={<div className="panel-loading" role="status">LOADING PRODUCTION TOOLS…</div>}>
          <BroadcastGraphics />
          <BroadcastPanel
            isOwner={isOwner}
            roomCode={roomCode}
            getProgramStream={() => startProgramCompositor() || currentProgramMediaStream()}
          />
          <ReplayStudio
            roomCode={roomCode}
            networkId={networkId}
            isOwner={isOwner}
            programMaster={isOwner ? pendingProgramMaster : null}
            onPublishProgram={isOwner ? publishPendingProgramMaster : null}
            onDeleteProgram={isOwner ? deletePendingProgramMaster : null}
          />
        </Suspense>
      </main>

      <footer>
        <span>URBAN DIRECTOR STUDIO ENGINE</span>
        <span><i/> SYSTEM READY</span>
        <span>ROOM {roomCode}</span>
        <span>00:00:00</span>
      </footer>

      {showSetNames && (
        <div className="modal-backdrop" onClick={() => setShowSetNames(false)}>
          <form className="join-modal set-names-modal" onSubmit={saveCameraNames} onClick={event => event.stopPropagation()}>
            <button type="button" className="modal-close" onClick={() => setShowSetNames(false)}><X/></button>
            <div className="join-icon"><Type size={27}/></div>
            <span className="eyebrow">CAMERA LABELS</span>
            <h2>Set camera names</h2>
            <p>These names stay synchronized across Multiview, Preview, Program, Main Cam, Master Audio, and camera communications.</p>
            <div className="camera-name-grid">
              {cameras.map(camera => (
                <label key={camera.id}>
                  <span>CAM {String(camera.id).padStart(2, "0")}</span>
                  <input
                    value={draftCameraNames[camera.id] ?? ""}
                    onChange={event => setDraftCameraNames(current => ({
                      ...current,
                      [camera.id]: event.target.value
                    }))}
                    maxLength={80}
                    placeholder={`Camera ${String(camera.id).padStart(2, "0")}`}
                  />
                </label>
              ))}
            </div>
            <div className="set-names-actions">
              <button type="button" onClick={() => setShowSetNames(false)}>CANCEL</button>
              <button type="submit">SAVE NAMES</button>
            </div>
          </form>
        </div>
      )}

      <PopoutPortals
        workspace={popoutWorkspace}
        sources={{ directorStream, screenStream, wirelessCameras, remoteStreams, demoStills }}
        preview={preview}
        program={programComposition}
        main={mainCamera}
        mode={compositionMode}
        secondary={secondaryPreview}
        standby={standby}
        replay={{ mode: instantReplayMode, url: instantReplayUrl }}
        roomCode={roomCode}
        cameraNames={cameraNames}
        acquireProgramStream={() => startProgramCompositor()}
      />

      <StudioGuide open={showTips} onClose={() => setShowTips(false)} />

      {showGuests && <div className="modal-backdrop" onClick={()=>setShowGuests(false)}>
        <div className="join-modal" onClick={e=>e.stopPropagation()}>
          <button className="modal-close" onClick={()=>setShowGuests(false)}><X/></button>
          <GuestLobby inviteUrl={guestInvite} guests={guests} network={networkId} room={roomCode} privateGuest={privateGuest} onPrivateChange={(id,active)=>{
              setPrivateGuest(old=>active?id:old===id?null:old);
              if(active&&programAudioMixerRef.current){programAudioStateRef.current.privateTalk=true;syncProgramAudioMixer(programAudioMixerRef.current,programAudioStateRef.current);}
            }}
            onCreateInvite={async ()=>{
              const response=await apiFetch("/api/guest/invite",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({room:roomCode})});
              const data=await response.json();
              if(!response.ok||!data.invite?.token)throw Error(data.error||"Invitation failed");
              const q=new URLSearchParams({network:data.invite.networkId,room:data.invite.room,join:data.invite.token});
              setGuestInvite(publicOrigin()+"/guest?"+q);
            }}
            onAdmit={id=>{setGuestError("");socket.emit("guest:admit",{id});}}
            onDisconnect={id=>socket.emit("guest:disconnect",{id})}
            onMute={(id,muted)=>{updateCameraAudio(id,{muted});setGuests(list=>list.map(g=>g.id===id?{...g,muted}:g));}}
          />
          <p>Admitted guests appear in Multiview. Use Preview and TAKE to put them on air. Enable their microphone in Master Audio.</p>
          <section aria-label="Audience chat"><h2>Live audience chat</h2><div role="log" style={{maxHeight:220,overflow:"auto"}}>{audienceMessages.map(m=><div key={m.id}><strong>{m.name}</strong> <small>{m.source}</small><p>{m.text}</p>{m.senderId&&<button onClick={()=>socket.emit("audience:invite",{id:m.senderId})}>＋ Invite guest</button>}<button onClick={()=>socket.emit("audience:remove",{id:m.id})}>Remove comment</button></div>)}</div><form onSubmit={e=>{e.preventDefault();if(audienceDraft.trim()){socket.emit("audience:chat",{text:audienceDraft});setAudienceDraft("");}}}><input aria-label="Audience message" maxLength={500} value={audienceDraft} onChange={e=>setAudienceDraft(e.target.value)}/><button type="submit">Send</button></form></section>
          {guestError&&<p role="alert">{guestError}</p>}
        </div>
      </div>}
      {showJoin && (
        <div className="modal-backdrop" onClick={() => setShowJoin(false)}>
          <div className="join-modal" onClick={e => e.stopPropagation()}>
            <button className="modal-close" onClick={() => setShowJoin(false)}><X/></button>
            <div className="join-icon"><Smartphone size={29}/></div>
            <span className="eyebrow">ADD WIRELESS CAMERA</span>
            <h2>Join this production</h2>
            <p>
              This QR code is locked to <strong>{cameraInvite?.networkName || network?.name || "this company network"}</strong>
              {" "}and room {roomCode}. Cameras using another company's QR code cannot enter this production.
            </p>
            <div className="qr-wrap">
              {joinUrl ? (
                <QRCodeSVG value={joinUrl} size={190}/>
              ) : (
                <span>{cameraInviteStatus || "CREATING SECURE CAMERA QR…"}</span>
              )}
            </div>
            <div className="room-code"><span>NETWORK / ROOM</span><strong>{network?.name || "LOADING"} • {roomCode}</strong></div>

            {cameraInvite?.expiresAt && (
              <div className="camera-invite-expiry">
                SECURE INVITE EXPIRES {new Date(cameraInvite.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
              </div>
            )}

            {cameraInviteStatus && (
              <div className="camera-invite-status" role="status">{cameraInviteStatus}</div>
            )}

            <p className="camera-battery-invite-note">For iPhone battery status, choose OPEN IPHONE APP on the phone's setup screen. Browser video does not include an iPhone battery reading.</p>
            <div className="camera-invite-actions">
              <button type="button" onClick={() => void shareCameraInvite("copy")}>
                <Copy size={15}/> COPY LINK
              </button>
              <button type="button" onClick={() => void shareCameraInvite("text")}>
                <MessageSquare size={15}/> TEXT
              </button>
              <button type="button" onClick={() => void shareCameraInvite("email")}>
                <Mail size={15}/> EMAIL
              </button>
              <button type="button" onClick={() => void shareCameraInvite("share")}>
                <Share2 size={15}/> SHARE
              </button>
            </div>

            <button
              className="camera-demo"
              disabled={!joinUrl}
              onClick={() => {
                if (joinUrl) window.location.assign(joinUrl);
              }}
            >
              OPEN CAMERA MODE ON THIS DEVICE
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
