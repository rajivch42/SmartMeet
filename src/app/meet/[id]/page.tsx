'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { Meeting } from '@/types/database';
import { createClient } from '@/lib/supabase/client';
import { useLiveTranscription } from '@/lib/hooks/useLiveTranscription';
import {
  Mic,
  MicOff,
  Video,
  VideoOff,
  PhoneOff,
  Sparkles,
  MessageSquare,
  Users,
  ShieldCheck,
  CheckCircle2,
  Clock,
  Radio,
  AlertCircle,
  MonitorUp,
  Layers,
  Copy,
  Check,
  Share2,
  Volume2,
  RefreshCw,
  Captions,
  Send,
  X,
  Crown,
  UserX,
  LogOut,
} from 'lucide-react';
import '../meet.css';

// Dynamic import for Jitsi if user switches to Jitsi Mode
const JitsiMeeting = dynamic(
  () => import('@jitsi/react-sdk').then((mod) => mod.JitsiMeeting),
  { ssr: false }
);

interface TranscriptLine {
  id: string;
  speaker: string;
  text: string;
  timestamp: string;
  isSelf: boolean;
}

interface ChatMessage {
  id: string;
  sender: string;
  text: string;
  timestamp: string;
  isSelf: boolean;
}

/**
 * Merges consecutive segments from the same speaker into a single continuous chat bubble.
 * Starts a new chat bubble only when a different speaker speaks or the list is empty.
 */
function mergeSpeakerTurn(prev: TranscriptLine[], incoming: TranscriptLine): TranscriptLine[] {
  const cleanIncoming = incoming.text.replace(/\s+/g, ' ').trim();
  if (!cleanIncoming) return prev;

  if (prev.length > 0) {
    const last = prev[prev.length - 1];
    if (last.speaker.trim().toLowerCase() === incoming.speaker.trim().toLowerCase()) {
      const updated = [...prev];
      const existing = last.text.trim();
      // Avoid appending an exact repeat at the tail
      const combined = existing.toLowerCase().endsWith(cleanIncoming.toLowerCase())
        ? existing
        : `${existing}${/[.!?]$/.test(existing) ? ' ' : '. '}${cleanIncoming}`;

      updated[prev.length - 1] = {
        ...last,
        text: combined,
        timestamp: incoming.timestamp,
      };
      return updated;
    }
  }

  return [...prev, { ...incoming, text: cleanIncoming }];
}

interface RemotePeer {
  peerId: string;
  userId?: string;
  name: string;
  isHost?: boolean;
  isMicOn?: boolean;
  isVideoOn?: boolean;
  stream?: MediaStream;
}

function getIceServers(): RTCConfiguration {
  const iceServers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ];

  const turnUrl = process.env.NEXT_PUBLIC_TURN_URL;
  const turnUser = process.env.NEXT_PUBLIC_TURN_USERNAME;
  const turnCred = process.env.NEXT_PUBLIC_TURN_CREDENTIAL;

  if (turnUrl && turnUser && turnCred) {
    iceServers.push({
      urls: turnUrl,
      username: turnUser,
      credential: turnCred,
    });
  }

  return { iceServers };
}

/**
 * Caps outgoing WebRTC video bitrate so a 4-5 person full mesh stays smooth on standard Wi-Fi (~2 Mbps total).
 */
async function capPeerVideoBitrate(pc: RTCPeerConnection, maxBps = 450_000) {
  const senders = pc.getSenders();
  for (const sender of senders) {
    if (sender.track?.kind === 'video') {
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = maxBps;
        await sender.setParameters(params);
      } catch {}
    }
  }
}

export default function MeetingStudioPage() {
  const params = useParams();
  const router = useRouter();
  const meetingId = (params.id as string) || 'room-general';

  // State
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [loadingMeeting, setLoadingMeeting] = useState(true);

  // Audio / Video Hardware State
  const [isMicOn, setIsMicOn] = useState(true);
  const [isVideoOn, setIsVideoOn] = useState(true);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicId, setSelectedMicId] = useState<string>('');

  // Studio Mode: 'native' (instant camera, 0 lobby) or 'jitsi'
  const [callMode, setCallMode] = useState<'native' | 'jitsi'>('native');

  // Copy Link State
  const [copied, setCopied] = useState(false);

  // Transcripts, Meeting Chat & Captions Visibility State
  const [transcripts, setTranscripts] = useState<TranscriptLine[]>([]);
  const [interimText, setInterimText] = useState<string>('');
  const [peerInterims, setPeerInterims] = useState<Record<string, { name: string; text: string }>>({});
  const [showCaptions, setShowCaptions] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<'chat' | 'captions'>('chat');
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Multi-Peer WebRTC Mesh (up to 5-6 participants)
  const myPeerId = useRef(`peer-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`).current;
  const [remotePeers, setRemotePeers] = useState<Record<string, RemotePeer>>({});
  const peerConnectionsRef = useRef<Record<string, RTCPeerConnection>>({});
  const channelRef = useRef<any>(null);

  // Local Media & Hardware Refs
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioAnimFrameRef = useRef<number | null>(null);
  const seenCaptionIdsRef = useRef<Set<string>>(new Set());
  const transcriptsRef = useRef<TranscriptLine[]>([]);
  transcriptsRef.current = transcripts;
  const interimTextRef = useRef<string>('');
  interimTextRef.current = interimText;

  const [userName, setUserName] = useState<string>('Participant');
  const [isHost, setIsHost] = useState<boolean>(false);
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [mediaReady, setMediaReady] = useState<boolean>(false);
  const [showEndMenu, setShowEndMenu] = useState<boolean>(false);
  const [roomNotice, setRoomNotice] = useState<string | null>(null);

  const userNameRef = useRef(userName);
  userNameRef.current = userName;
  const currentUserIdRef = useRef<string | null>(null);
  const isHostRef = useRef(isHost);
  isHostRef.current = isHost;
  const isMicOnRef = useRef(isMicOn);
  isMicOnRef.current = isMicOn;
  const isVideoOnRef = useRef(isVideoOn);
  isVideoOnRef.current = isVideoOn;

  // 1. Fetch authenticated user profile & meeting host ownership BEFORE starting WebRTC
  useEffect(() => {
    let active = true;
    async function load() {
      let resolvedUserId: string | null = null;
      let resolvedName = 'Participant';

      try {
        const supabase = createClient();
        const { data: authData } = await supabase.auth.getUser();
        if (authData?.user) {
          resolvedUserId = authData.user.id;
          const meta = authData.user.user_metadata || {};
          resolvedName =
            meta.full_name ||
            meta.name ||
            authData.user.email?.split('@')[0] ||
            'Participant';
        }
      } catch (err) {
        console.warn('Could not load auth user:', err);
      }

      if (!active) return;
      setUserName(resolvedName);
      userNameRef.current = resolvedName;
      currentUserIdRef.current = resolvedUserId;

      try {
        setLoadingMeeting(true);
        const res = await fetch(`/api/meetings/${meetingId}`, { cache: 'no-store' });
        if (res.ok) {
          const json = await res.json();
          if (json.data?.meeting && active) {
            const loaded: Meeting = json.data.meeting;
            setMeeting(loaded);
            const ownerMatch =
              Boolean(resolvedUserId && loaded.user_id === resolvedUserId) ||
              loaded.user_id === 'current-user';
            setIsHost(ownerMatch);
            isHostRef.current = ownerMatch;
            setLoadingMeeting(false);
            setAuthReady(true);
            return;
          }
        }
      } catch (err) {
        console.warn('Could not fetch meeting:', err);
      }

      if (!active) return;
      // Custom ad-hoc URL room fallback
      setMeeting({
        id: meetingId,
        user_id: resolvedUserId || 'current-user',
        title: meetingId.includes('-') ? `Team Sync (${meetingId.slice(0, 8)})` : `Meeting: ${meetingId}`,
        meeting_url: typeof window !== 'undefined' ? window.location.href : `/meet/${meetingId}`,
        start_time: new Date().toISOString(),
        end_time: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        status: 'in_progress',
        attendees: [{ name: resolvedName, email: '' }],
        external_calendar_id: null,
        recall_bot_id: null,
        error_message: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      setIsHost(true);
      isHostRef.current = true;
      setLoadingMeeting(false);
      setAuthReady(true);
    }
    load();
    return () => {
      active = false;
    };
  }, [meetingId]);

  // 2. Timer
  useEffect(() => {
    const interval = setInterval(() => {
      setElapsedSeconds((s) => s + 1);
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  const formatElapsed = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const remaining = sec % 60;
    return `${mins.toString().padStart(2, '0')}:${remaining.toString().padStart(2, '0')}`;
  };

  // 3. Copy Link Action
  const handleCopyLink = useCallback(() => {
    if (typeof window !== 'undefined') {
      const shareUrl = window.location.href;
      navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }
  }, []);

  // Auto-scroll transcript / chat feed smoothly
  useEffect(() => {
    if (feedEndRef.current) {
      feedEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [transcripts, interimText, peerInterims, chatMessages, sidebarTab]);

  // Shared helper: binds AudioContext frequency visualizer to any active MediaStream
  const attachAudioVisualizer = useCallback((stream: MediaStream) => {
    if (audioAnimFrameRef.current) {
      cancelAnimationFrame(audioAnimFrameRef.current);
      audioAnimFrameRef.current = null;
    }
    if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
      audioContextRef.current.close().catch(() => {});
    }

    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx || stream.getAudioTracks().length === 0) return;

      const ctx = new AudioCtx();
      audioContextRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      source.connect(analyser);

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const updateAudioLevel = () => {
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
          sum += dataArray[i];
        }
        const avg = sum / dataArray.length;
        setAudioLevel(Math.min(100, Math.round((avg / 128) * 100)));
        audioAnimFrameRef.current = requestAnimationFrame(updateAudioLevel);
      };
      updateAudioLevel();
    } catch (e) {
      console.warn('Audio analyser init warning:', e);
    }
  }, []);

  const refreshAudioDevices = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const mics = devices.filter((d) => d.kind === 'audioinput');
      setAudioDevices(mics);
    } catch {}
  }, []);

  // 4. Initialize Single Unified Camera & Microphone Stream (480p@24fps for smooth 4-5 person mesh)
  const startCamera = useCallback(async () => {
    let acquiredStream: MediaStream | null = null;
    try {
      acquiredStream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 24, max: 30 },
          facingMode: 'user',
        },
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch {
      // Fallback: if camera is missing or locked by another window, join cleanly with audio-only
      try {
        acquiredStream = await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        setIsVideoOn(false);
        isVideoOnRef.current = false;
        setRoomNotice('Joined in audio-only mode (camera unavailable).');
      } catch (audioErr) {
        console.warn('Camera/mic access error:', audioErr);
        setIsVideoOn(false);
        setIsMicOn(false);
        isVideoOnRef.current = false;
        isMicOnRef.current = false;
        setErrorMsg('Camera or Microphone blocked. Joined in listen-only mode.');
      }
    }

    if (acquiredStream) {
      localStreamRef.current = acquiredStream;
      setLocalStream(acquiredStream);

      const activeMicId = acquiredStream.getAudioTracks()[0]?.getSettings()?.deviceId;
      if (activeMicId) {
        setSelectedMicId(activeMicId);
      }
      await refreshAudioDevices();

      if (localVideoRef.current) {
        localVideoRef.current.srcObject = acquiredStream;
      }

      attachAudioVisualizer(acquiredStream);
    }

    setMediaReady(true);
  }, [attachAudioVisualizer, refreshAudioDevices]);

  // Switch microphone live without dropping WebRTC call or video stream
  const handleSwitchMic = useCallback(
    async (deviceId: string) => {
      if (!deviceId) return;
      try {
        const audioOnlyStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: { exact: deviceId },
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });

        const newAudioTrack = audioOnlyStream.getAudioTracks()[0];
        if (!newAudioTrack) return;
        newAudioTrack.enabled = isMicOn;

        const existingStream = localStreamRef.current;
        const videoTracks = existingStream ? existingStream.getVideoTracks() : [];

        if (existingStream) {
          existingStream.getAudioTracks().forEach((t) => t.stop());
        }

        const updatedStream = new MediaStream([...videoTracks, newAudioTrack]);
        localStreamRef.current = updatedStream;
        setLocalStream(updatedStream);
        setSelectedMicId(deviceId);

        if (localVideoRef.current && !isScreenSharing) {
          localVideoRef.current.srcObject = updatedStream;
        }

        // Replace audio track seamlessly on all active WebRTC peer connections
        Object.values(peerConnectionsRef.current).forEach((pc) => {
          const audioSender = pc.getSenders().find((s) => s.track?.kind === 'audio');
          if (audioSender) {
            audioSender.replaceTrack(newAudioTrack).catch(() => {});
          }
        });

        attachAudioVisualizer(updatedStream);
      } catch (err) {
        console.warn('Could not switch microphone:', err);
        setErrorMsg('Could not switch to selected microphone.');
      }
    },
    [attachAudioVisualizer, isMicOn, isScreenSharing]
  );

  // Listen for USB / Bluetooth headset plug/unplug events
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.addEventListener) return;
    navigator.mediaDevices.addEventListener('devicechange', refreshAudioDevices);
    return () => {
      navigator.mediaDevices.removeEventListener('devicechange', refreshAudioDevices);
    };
  }, [refreshAudioDevices]);

  // 5. Supabase Realtime Multi-Peer WebRTC Mesh Signaling (runs ONLY after authReady & mediaReady)
  useEffect(() => {
    if (callMode !== 'native' || !authReady || !mediaReady) return;

    const supabase = createClient();
    const cleanRoom = meetingId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    const channel = supabase.channel(`meet:${cleanRoom}`, {
      config: {
        broadcast: { self: false },
        presence: { key: myPeerId },
      },
    });
    channelRef.current = channel;

    const peerUserMap: Record<string, string> = {};
    const disconnectTimers: Record<string, ReturnType<typeof setTimeout>> = {};

    const removePeer = (targetId: string) => {
      if (!targetId || targetId === myPeerId) return;
      if (disconnectTimers[targetId]) {
        clearTimeout(disconnectTimers[targetId]);
        delete disconnectTimers[targetId];
      }
      delete peerUserMap[targetId];
      if (peerConnectionsRef.current[targetId]) {
        try {
          peerConnectionsRef.current[targetId].close();
        } catch {}
        delete peerConnectionsRef.current[targetId];
      }
      setRemotePeers((prev) => {
        if (!prev[targetId]) return prev;
        const copy = { ...prev };
        delete copy[targetId];
        return copy;
      });
      setPeerInterims((prev) => {
        if (!prev[targetId]) return prev;
        const copy = { ...prev };
        delete copy[targetId];
        return copy;
      });
    };

    const evictSameUserGhosts = (remoteUserId: string | undefined | null, activePeerId: string) => {
      if (!remoteUserId) return;
      const stalePeerIds = Object.entries(peerUserMap)
        .filter(([id, uId]) => uId === remoteUserId && id !== activePeerId)
        .map(([id]) => id);
      stalePeerIds.forEach((oldId) => removePeer(oldId));
    };

    // Helper: Create Peer Connection for a remote peer with deterministic glare-free offer rule
    const createPeerConn = (
      targetPeerId: string,
      peerName: string,
      peerIsHost = false,
      peerMicOn = true,
      peerVideoOn = true,
      peerUserId?: string
    ) => {
      evictSameUserGhosts(peerUserId, targetPeerId);
      if (peerUserId) {
        peerUserMap[targetPeerId] = peerUserId;
      }

      const mergeWithoutSameUserGhosts = (prev: Record<string, RemotePeer>) => {
        if (!peerUserId) return prev;
        const next: Record<string, RemotePeer> = {};
        for (const [id, peer] of Object.entries(prev)) {
          if (id === targetPeerId || peer.userId !== peerUserId) {
            next[id] = peer;
          }
        }
        return next;
      };

      if (peerConnectionsRef.current[targetPeerId]) {
        setRemotePeers((prev) => {
          const cleaned = mergeWithoutSameUserGhosts(prev);
          return {
            ...cleaned,
            [targetPeerId]: {
              ...cleaned[targetPeerId],
              peerId: targetPeerId,
              userId: peerUserId || cleaned[targetPeerId]?.userId,
              name: peerName || cleaned[targetPeerId]?.name || 'Participant',
              isHost: peerIsHost,
              isMicOn: peerMicOn,
              isVideoOn: peerVideoOn,
            },
          };
        });
        return peerConnectionsRef.current[targetPeerId];
      }

      setRemotePeers((prev) => {
        const cleaned = mergeWithoutSameUserGhosts(prev);
        return {
          ...cleaned,
          [targetPeerId]: {
            peerId: targetPeerId,
            userId: peerUserId,
            name: peerName || 'Participant',
            isHost: peerIsHost,
            isMicOn: peerMicOn,
            isVideoOn: peerVideoOn,
          },
        };
      });

      const pc = new RTCPeerConnection(getIceServers());
      peerConnectionsRef.current[targetPeerId] = pc;
      const shouldOffer = myPeerId > targetPeerId;

      // Add local audio/video tracks (prefer active screen track if sharing)
      const activeStream = localStreamRef.current;
      if (activeStream) {
        activeStream.getTracks().forEach((track) => {
          const trackToSend =
            track.kind === 'video' && screenStreamRef.current?.getVideoTracks()[0]
              ? screenStreamRef.current.getVideoTracks()[0]
              : track;
          pc.addTrack(trackToSend, activeStream);
        });
        capPeerVideoBitrate(pc, 450_000);
      }

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          channel.send({
            type: 'broadcast',
            event: 'signal',
            payload: {
              from: myPeerId,
              to: targetPeerId,
              candidate: event.candidate,
            },
          });
        }
      };

      pc.ontrack = (event) => {
        setRemotePeers((prev) => {
          const existing = prev[targetPeerId];
          const stream = event.streams[0] || existing?.stream || new MediaStream();
          if (!stream.getTracks().some((t) => t.id === event.track.id)) {
            stream.addTrack(event.track);
          }
          return {
            ...prev,
            [targetPeerId]: {
              peerId: targetPeerId,
              userId: existing?.userId || peerUserId,
              name: existing?.name || peerName || 'Participant',
              isHost: existing?.isHost ?? peerIsHost,
              isMicOn: existing?.isMicOn ?? peerMicOn,
              isVideoOn: existing?.isVideoOn ?? peerVideoOn,
              stream,
            },
          };
        });
      };

      const handleConnStateChange = () => {
        const connState = pc.connectionState;
        const iceState = pc.iceConnectionState;

        if (connState === 'connected' || iceState === 'connected' || iceState === 'completed') {
          if (disconnectTimers[targetPeerId]) {
            clearTimeout(disconnectTimers[targetPeerId]);
            delete disconnectTimers[targetPeerId];
          }
          return;
        }

        if (connState === 'closed') {
          removePeer(targetPeerId);
          return;
        }

        if (iceState === 'failed' && shouldOffer) {
          try {
            pc.restartIce();
          } catch {}
        }

        if (
          connState === 'disconnected' ||
          connState === 'failed' ||
          iceState === 'disconnected' ||
          iceState === 'failed'
        ) {
          if (!disconnectTimers[targetPeerId]) {
            disconnectTimers[targetPeerId] = setTimeout(() => {
              delete disconnectTimers[targetPeerId];
              const latestConn = pc.connectionState;
              const latestIce = pc.iceConnectionState;
              if (
                latestConn === 'disconnected' ||
                latestConn === 'failed' ||
                latestConn === 'closed' ||
                latestIce === 'disconnected' ||
                latestIce === 'failed' ||
                latestIce === 'closed'
              ) {
                removePeer(targetPeerId);
              }
            }, 6000);
          }
        }
      };

      pc.oniceconnectionstatechange = handleConnStateChange;
      pc.onconnectionstatechange = handleConnStateChange;

      // Deterministic offerer: only the peer with lexicographically higher peerId sends the initial offer
      if (shouldOffer) {
        pc.createOffer()
          .then((offer) => pc.setLocalDescription(offer))
          .then(() => {
            channel.send({
              type: 'broadcast',
              event: 'signal',
              payload: {
                from: myPeerId,
                to: targetPeerId,
                userId: currentUserIdRef.current,
                name: userNameRef.current,
                isHost: isHostRef.current,
                sdp: pc.localDescription,
              },
            });
          })
          .catch((err) => console.warn('Offer creation error:', err));
      }

      return pc;
    };

    channel
      .on('broadcast', { event: 'peer_join' }, ({ payload }) => {
        const {
          peerId: remoteId,
          userId: remoteUserId,
          name: remoteName,
          isHost: remoteIsHost,
          isMicOn: remoteMic,
          isVideoOn: remoteVideo,
        } = payload;
        if (!remoteId || remoteId === myPeerId) return;

        // If another authenticated host already exists in an unowned ad-hoc room, defer host badge cleanly
        if (remoteIsHost && meeting?.user_id === 'current-user') {
          setIsHost(false);
          isHostRef.current = false;
        }

        // Send peer_welcome directly back so the newcomer learns our name, host status, and triggers deterministic offer
        channel.send({
          type: 'broadcast',
          event: 'peer_welcome',
          payload: {
            to: remoteId,
            peerId: myPeerId,
            userId: currentUserIdRef.current,
            name: userNameRef.current,
            isHost: isHostRef.current,
            isMicOn: isMicOnRef.current,
            isVideoOn: isVideoOnRef.current,
          },
        });

        createPeerConn(
          remoteId,
          remoteName,
          Boolean(remoteIsHost),
          remoteMic ?? true,
          remoteVideo ?? true,
          remoteUserId
        );
      })
      .on('broadcast', { event: 'peer_welcome' }, ({ payload }) => {
        if (!payload || payload.to !== myPeerId) return;
        const {
          peerId: remoteId,
          userId: remoteUserId,
          name: remoteName,
          isHost: remoteIsHost,
          isMicOn: remoteMic,
          isVideoOn: remoteVideo,
        } = payload;
        if (!remoteId || remoteId === myPeerId) return;

        if (remoteIsHost && meeting?.user_id === 'current-user') {
          setIsHost(false);
          isHostRef.current = false;
        }

        createPeerConn(
          remoteId,
          remoteName,
          Boolean(remoteIsHost),
          remoteMic ?? true,
          remoteVideo ?? true,
          remoteUserId
        );
      })
      .on('broadcast', { event: 'signal' }, async ({ payload }) => {
        const { from, to, sdp, candidate, userId: remoteUserId, name: remoteName, isHost: remoteIsHost } = payload;
        if (to !== myPeerId) return;

        evictSameUserGhosts(remoteUserId, from);
        let pc = peerConnectionsRef.current[from];
        if (!pc) {
          pc = createPeerConn(
            from,
            remoteName || 'Participant',
            Boolean(remoteIsHost),
            true,
            true,
            remoteUserId
          );
        }

        if (sdp) {
          try {
            await pc.setRemoteDescription(new RTCSessionDescription(sdp));
            if (sdp.type === 'offer') {
              const answer = await pc.createAnswer();
              await pc.setLocalDescription(answer);
              channel.send({
                type: 'broadcast',
                event: 'signal',
                payload: {
                  from: myPeerId,
                  to: from,
                  userId: currentUserIdRef.current,
                  name: userNameRef.current,
                  isHost: isHostRef.current,
                  sdp: pc.localDescription,
                },
              });
            }
          } catch (sdpErr) {
            console.warn('SDP negotiation warning:', sdpErr);
          }
        } else if (candidate) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
          } catch (e) {
            console.warn('ICE Candidate add warning:', e);
          }
        }
      })
      .on('broadcast', { event: 'peer_media_state' }, ({ payload }) => {
        if (!payload || !payload.peerId) return;
        setRemotePeers((prev) => {
          const existing = prev[payload.peerId];
          if (!existing) return prev;
          return {
            ...prev,
            [payload.peerId]: {
              ...existing,
              isMicOn: payload.isMicOn ?? existing.isMicOn,
              isVideoOn: payload.isVideoOn ?? existing.isVideoOn,
            },
          };
        });
      })
      .on('broadcast', { event: 'host_mute' }, ({ payload }) => {
        if (payload?.targetPeerId === myPeerId && localStreamRef.current) {
          const audioTrack = localStreamRef.current.getAudioTracks()[0];
          if (audioTrack) {
            audioTrack.enabled = false;
          }
          setIsMicOn(false);
          isMicOnRef.current = false;
          setRoomNotice('You were muted by the meeting host.');
          channel.send({
            type: 'broadcast',
            event: 'peer_media_state',
            payload: { peerId: myPeerId, isMicOn: false, isVideoOn: isVideoOnRef.current },
          });
        }
      })
      .on('broadcast', { event: 'host_kick' }, ({ payload }) => {
        if (payload?.targetPeerId === myPeerId) {
          if (localStreamRef.current) {
            localStreamRef.current.getTracks().forEach((t) => t.stop());
          }
          setRoomNotice('You were removed from this meeting by the host.');
          setTimeout(() => router.push('/dashboard'), 1500);
        }
      })
      .on('broadcast', { event: 'meeting_ended' }, ({ payload }) => {
        if (localStreamRef.current) {
          localStreamRef.current.getTracks().forEach((t) => t.stop());
        }
        setRoomNotice(`${payload?.endedBy || 'The host'} ended the meeting.`);
        setTimeout(() => router.push('/dashboard'), 1800);
      })
      .on('broadcast', { event: 'peer_caption' }, ({ payload }) => {
        if (payload && payload.line) {
          const lineId = payload.line.id as string;
          if (seenCaptionIdsRef.current.has(lineId)) return;
          seenCaptionIdsRef.current.add(lineId);
          setTranscripts((prev) => mergeSpeakerTurn(prev, { ...payload.line, isSelf: false }));
        }
      })
      .on('broadcast', { event: 'peer_chat' }, ({ payload }) => {
        if (payload && payload.message) {
          const msg = payload.message as ChatMessage;
          setChatMessages((prev) => {
            if (prev.some((m) => m.id === msg.id)) return prev;
            return [...prev, { ...msg, isSelf: false }];
          });
        }
      })
      .on('broadcast', { event: 'peer_interim' }, ({ payload }) => {
        if (payload && payload.peerId) {
          setPeerInterims((prev) => {
            if (!payload.text) {
              const copy = { ...prev };
              delete copy[payload.peerId];
              return copy;
            }
            return {
              ...prev,
              [payload.peerId]: { name: payload.name, text: payload.text },
            };
          });
        }
      })
      .on('broadcast', { event: 'peer_leave' }, ({ payload }) => {
        if (payload?.peerId) {
          removePeer(payload.peerId);
        }
      })
      .on('presence', { event: 'join' }, ({ key, newPresences }) => {
        const joinedList = (newPresences || []) as Array<{ peerId?: string; userId?: string }>;
        for (const p of joinedList) {
          const joinedPeerId = p?.peerId || key;
          if (joinedPeerId && joinedPeerId !== myPeerId && p?.userId) {
            evictSameUserGhosts(p.userId, joinedPeerId);
          }
        }
      })
      .on('presence', { event: 'leave' }, ({ key, leftPresences }) => {
        if (key && key !== myPeerId) {
          removePeer(key);
        }
        const leftList = (leftPresences || []) as Array<{ peerId?: string }>;
        for (const p of leftList) {
          if (p?.peerId && p.peerId !== myPeerId) {
            removePeer(p.peerId);
          }
        }
      })
      .subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          channel.send({
            type: 'broadcast',
            event: 'peer_join',
            payload: {
              peerId: myPeerId,
              userId: currentUserIdRef.current,
              name: userNameRef.current,
              isHost: isHostRef.current,
              isMicOn: isMicOnRef.current,
              isVideoOn: isVideoOnRef.current,
            },
          });
          try {
            await channel.track({
              peerId: myPeerId,
              userId: currentUserIdRef.current,
              name: userNameRef.current,
            });
          } catch {}
        }
      });

    let hasSentLeave = false;
    const sendLeave = () => {
      if (hasSentLeave) return;
      hasSentLeave = true;
      try {
        channel.send({
          type: 'broadcast',
          event: 'peer_leave',
          payload: { peerId: myPeerId },
        });
      } catch {}
      try {
        channel.untrack();
      } catch {}
    };

    window.addEventListener('pagehide', sendLeave);
    window.addEventListener('beforeunload', sendLeave);

    return () => {
      window.removeEventListener('pagehide', sendLeave);
      window.removeEventListener('beforeunload', sendLeave);
      Object.values(disconnectTimers).forEach((timer) => clearTimeout(timer));
      sendLeave();
      supabase.removeChannel(channel);
      Object.values(peerConnectionsRef.current).forEach((pc) => pc.close());
      peerConnectionsRef.current = {};
    };
  }, [callMode, authReady, mediaReady, meetingId, myPeerId, router]);

  useEffect(() => {
    if (callMode === 'native' && authReady) {
      startCamera();
    }
    return () => {
      if (audioAnimFrameRef.current) {
        cancelAnimationFrame(audioAnimFrameRef.current);
      }
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => t.stop());
      }
      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        audioContextRef.current.close().catch(() => {});
      }
    };
  }, [callMode, authReady, startCamera]);

  // Toggle Microphone & sync state across all peers
  const toggleMic = () => {
    if (localStreamRef.current) {
      const audioTrack = localStreamRef.current.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        const nextMic = audioTrack.enabled;
        setIsMicOn(nextMic);
        isMicOnRef.current = nextMic;
        if (channelRef.current) {
          channelRef.current.send({
            type: 'broadcast',
            event: 'peer_media_state',
            payload: { peerId: myPeerId, isMicOn: nextMic, isVideoOn: isVideoOnRef.current },
          });
        }
      }
    }
  };

  // Toggle Video & sync state across all peers
  const toggleVideo = () => {
    if (localStreamRef.current) {
      const videoTrack = localStreamRef.current.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.enabled = !videoTrack.enabled;
        const nextVid = videoTrack.enabled;
        setIsVideoOn(nextVid);
        isVideoOnRef.current = nextVid;
        if (channelRef.current) {
          channelRef.current.send({
            type: 'broadcast',
            event: 'peer_media_state',
            payload: { peerId: myPeerId, isMicOn: isMicOnRef.current, isVideoOn: nextVid },
          });
        }
      }
    }
  };

  // Toggle Screen Share (replaces video track across all peer connections so teammates see your screen!)
  const toggleScreenShare = async () => {
    const restoreCameraTrack = () => {
      const camTrack = localStreamRef.current?.getVideoTracks()[0] || null;
      Object.values(peerConnectionsRef.current).forEach((pc) => {
        const videoSender = pc.getSenders().find((s) => s.track?.kind === 'video');
        if (videoSender && camTrack) {
          videoSender.replaceTrack(camTrack).catch(() => {});
        }
      });
      if (localVideoRef.current && localStreamRef.current) {
        localVideoRef.current.srcObject = localStreamRef.current;
      }
      setIsScreenSharing(false);
    };

    if (isScreenSharing) {
      if (screenStreamRef.current) {
        screenStreamRef.current.getTracks().forEach((t) => t.stop());
        screenStreamRef.current = null;
      }
      restoreCameraTrack();
    } else {
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
        screenStreamRef.current = stream;
        const screenTrack = stream.getVideoTracks()[0];

        if (localVideoRef.current) {
          localVideoRef.current.srcObject = stream;
        }
        if (screenTrack) {
          Object.values(peerConnectionsRef.current).forEach((pc) => {
            const videoSender = pc.getSenders().find((s) => s.track?.kind === 'video');
            if (videoSender) {
              videoSender.replaceTrack(screenTrack).catch(() => {});
            }
          });
          screenTrack.onended = () => {
            screenStreamRef.current = null;
            restoreCameraTrack();
          };
        }
        setIsScreenSharing(true);
      } catch (e) {
        console.warn('Screen share canceled:', e);
      }
    }
  };

  // 6. Unified Single-Mic Live Transcription (Gemini Live Primary + Fixed Browser STT Fallback)
  const handleFinalTranscriptLine = useCallback(
    ({ speaker, text }: { speaker: string; text: string }) => {
      const timeStr = new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      const newLine: TranscriptLine = {
        id: `${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        speaker,
        text,
        timestamp: timeStr,
        isSelf: true,
      };

      seenCaptionIdsRef.current.add(newLine.id);
      setTranscripts((prev) => mergeSpeakerTurn(prev, newLine));
      setInterimText('');

      if (channelRef.current) {
        channelRef.current.send({
          type: 'broadcast',
          event: 'peer_caption',
          payload: { line: newLine },
        });
        channelRef.current.send({
          type: 'broadcast',
          event: 'peer_interim',
          payload: { peerId: myPeerId, name: speaker, text: '' },
        });
      }
    },
    [myPeerId]
  );

  const handleInterimTranscriptText = useCallback(
    (text: string) => {
      setInterimText(text);
      if (channelRef.current) {
        channelRef.current.send({
          type: 'broadcast',
          event: 'peer_interim',
          payload: { peerId: myPeerId, name: userName, text },
        });
      }
    },
    [myPeerId, userName]
  );

  const { sttMode, sttLabel, sttError, restartSTT } = useLiveTranscription({
    stream: localStream,
    isMicOn,
    speakerName: userName,
    enabled: callMode === 'native',
    onFinalLine: handleFinalTranscriptLine,
    onInterimText: handleInterimTranscriptText,
  });

  // Host Actions on Participants
  const handleHostMutePeer = (targetPeerId: string) => {
    if (!isHost || !channelRef.current) return;
    channelRef.current.send({
      type: 'broadcast',
      event: 'host_mute',
      payload: { targetPeerId },
    });
  };

  const handleHostKickPeer = (targetPeerId: string) => {
    if (!isHost || !channelRef.current) return;
    channelRef.current.send({
      type: 'broadcast',
      event: 'host_kick',
      payload: { targetPeerId },
    });
    if (peerConnectionsRef.current[targetPeerId]) {
      peerConnectionsRef.current[targetPeerId].close();
      delete peerConnectionsRef.current[targetPeerId];
    }
    setRemotePeers((prev) => {
      const copy = { ...prev };
      delete copy[targetPeerId];
      return copy;
    });
  };

  // Non-Host (or Host "Just Leave") exit without ending call
  const handleLeaveCallOnly = () => {
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
    }
    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((t) => t.stop());
    }
    router.push('/dashboard');
  };

  // 7. Host Only: End Meeting For Everyone & Run Gemini + Slack + Jira Pipeline
  const handleEndAndSummarize = async () => {
    if (!isHost || isSummarizing) return;
    setShowEndMenu(false);
    setIsSummarizing(true);
    setErrorMsg(null);

    const list = transcriptsRef.current;
    const pendingInterim = interimTextRef.current.trim();
    const combinedList =
      pendingInterim.length > 1
        ? mergeSpeakerTurn(list, {
            id: `final-${Date.now()}`,
            speaker: userName,
            text: pendingInterim,
            timestamp: formatElapsed(elapsedSeconds),
            isSelf: true,
          })
        : list;

    let rawText = '';
    const speakers = new Set<string>();

    if (combinedList.length > 0) {
      combinedList.forEach((l) => {
        speakers.add(l.speaker);
        rawText += `${l.speaker}: ${l.text}\n`;
      });
    } else {
      const mins = Math.floor(elapsedSeconds / 60);
      const secs = elapsedSeconds % 60;
      const durText = mins > 0 ? `${mins} min ${secs} sec` : `${secs} sec`;
      rawText = `${userName}: In-app meeting concluded (${durText}). No spoken audio lines were transcribed during this session.`;
      speakers.add(userName);
    }

    try {
      if (channelRef.current) {
        channelRef.current.send({
          type: 'broadcast',
          event: 'meeting_ended',
          payload: { meetingId: meeting?.id || meetingId, endedBy: userName },
        });
      }

      const res = await fetch('/api/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meeting_id: meeting?.id || meetingId,
          raw_text: rawText,
          speakers: Array.from(speakers),
          duration_seconds: elapsedSeconds || 60,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error?.message || 'Summarization failed');
      }

      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => t.stop());
      }
      if (screenStreamRef.current) {
        screenStreamRef.current.getTracks().forEach((t) => t.stop());
      }
      const targetMeetingId = data.data?.meeting_id || meeting?.id || meetingId;
      router.push(`/meetings/${targetMeetingId}?summarized=1`);
    } catch (err: any) {
      console.error('End & summarize error:', err);
      setErrorMsg(err.message || 'Failed to complete summary');
      setIsSummarizing(false);
    }
  };

  const handleToggleCaptions = () => {
    setShowCaptions((prev) => {
      const next = !prev;
      if (next) {
        setIsSidebarOpen(true);
        setSidebarTab('captions');
      } else {
        setSidebarTab('chat');
      }
      return next;
    });
  };

  const handleSendChat = (e: React.FormEvent) => {
    e.preventDefault();
    const text = chatInput.trim();
    if (!text) return;

    const msg: ChatMessage = {
      id: `chat-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      sender: userName,
      text,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      isSelf: true,
    };

    setChatMessages((prev) => [...prev, msg]);
    setChatInput('');

    if (channelRef.current) {
      channelRef.current.send({
        type: 'broadcast',
        event: 'peer_chat',
        payload: { message: msg },
      });
    }
  };

  const remotePeerList = Object.values(remotePeers);
  const totalPeers = 1 + remotePeerList.length;
  const gridClass = `grid-${Math.min(6, totalPeers)}`;

  return (
    <div className="meet-studio-root">
      {/* 1. Header Bar */}
      <header className="meet-header">
        <div className="meet-header-left">
          <Link href="/dashboard" className="meet-brand-badge" title="Back to Dashboard">
            <div className="meet-brand-icon">
              <Video size={18} />
            </div>
          </Link>

          <div className="meet-title-block">
            <h1 className="meet-title">
              {meeting?.title || 'Live Video Room'}
              <span className="meet-status-indicator">
                <span className="meet-status-dot-pulse" />
                {totalPeers > 1 ? `${totalPeers} In Room` : 'Live Studio'}
              </span>
              {isHost && (
                <span className="meet-host-badge" title="You are the meeting host">
                  <Crown size={11} />
                  <span>Host</span>
                </span>
              )}
            </h1>
          </div>
        </div>

        <div className="meet-header-right">
          {errorMsg && (
            <span style={{ color: '#F87171', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <AlertCircle size={14} />
              <span>{errorMsg}</span>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: '2px', display: 'flex', alignItems: 'center' }}
                aria-label="Dismiss error"
              >
                <X size={13} />
              </button>
            </span>
          )}

          {/* 🔗 1-Click Share Meeting Link Button */}
          <button
            type="button"
            onClick={handleCopyLink}
            className={`meet-share-btn ${copied ? 'copied' : ''}`}
            title="Click to copy full meeting link to invite teammates"
          >
            {copied ? <Check size={14} color="#10B981" /> : <Copy size={14} />}
            <span>{copied ? 'Link Copied!' : 'Share Room Link'}</span>
          </button>

          <div className="meet-pill-badge">
            <Clock size={13} color="#94A3B8" />
            <span>{formatElapsed(elapsedSeconds)}</span>
          </div>

          <div className="meet-pill-badge">
            <ShieldCheck size={13} color="#34D399" />
            <span>Zero Bot Needed</span>
          </div>

          {/* End & Summarize CTA (Host Only) or Leave Call (Guest) */}
          {isHost ? (
            <button
              type="button"
              onClick={handleEndAndSummarize}
              disabled={isSummarizing}
              className="btn-end-summarize"
              title="End meeting for all and trigger Gemini AI, Slack, and Jira"
            >
              {isSummarizing ? (
                <>
                  <div style={{ width: 14, height: 14, border: '2px solid #FFF', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 1s linear infinite' }} />
                  <span>Summarizing AI...</span>
                </>
              ) : (
                <>
                  <Sparkles size={14} color="#D1FAE5" />
                  <span>End & Summarize</span>
                </>
              )}
            </button>
          ) : (
            <button
              type="button"
              onClick={handleLeaveCallOnly}
              className="meet-mode-btn"
              title="Leave meeting"
            >
              <LogOut size={13} />
              <span>Leave Call</span>
            </button>
          )}
        </div>
      </header>

      {/* Dismissible Room Notice (Host Mute / Ended / Audio-only fallback) */}
      {roomNotice && (
        <div className="meet-toast-notice" role="status">
          <span>{roomNotice}</span>
          <button
            type="button"
            onClick={() => setRoomNotice(null)}
            style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: '2px', display: 'flex', alignItems: 'center' }}
            aria-label="Dismiss notice"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* 2. Workspace: Video Stage (Left) + Intelligence Drawer (Right) */}
      <div className="meet-workspace">
        {/* Left Stage */}
        <div className="meet-stage">
          <div className="meet-video-container">
            {callMode === 'native' ? (
              <div className={`meet-video-grid ${gridClass}`}>
                {/* Tile 0: You (Local Camera) */}
                <div className="meet-video-tile">
                  {isVideoOn ? (
                    <video
                      ref={localVideoRef}
                      autoPlay
                      muted
                      playsInline
                      className="meet-video-element"
                    />
                  ) : (
                    <div className="meet-video-avatar-fallback">
                      <div className="meet-avatar-circle">
                        {userName.charAt(0)}
                      </div>
                      <span style={{ fontSize: '14px', color: '#94A3B8' }}>Camera Off</span>
                    </div>
                  )}

                  {/* Name Tag & Audio Waveform */}
                  <div className="meet-tile-tag">
                    <div
                      className="meet-waveform-ring"
                      style={{
                        transform: `scale(${1 + (audioLevel / 100) * 0.8})`,
                        opacity: audioLevel > 5 ? 1 : 0.4,
                      }}
                    />
                    <span>{userName} (You)</span>
                    {isMicOn ? <Mic size={12} color="#10B981" /> : <MicOff size={12} color="#EF4444" />}
                  </div>
                </div>

                {/* Remote Peer Tiles (Attendees 2 through 6) */}
                {remotePeerList.map((peer) => {
                  const hasLiveVideo =
                    peer.isVideoOn !== false &&
                    Boolean(peer.stream?.getVideoTracks().some((t) => t.readyState === 'live'));

                  return (
                    <div key={peer.peerId} className="meet-video-tile">
                      {/* Always render hidden audio stream so remote voices NEVER cut out even if camera is off */}
                      {peer.stream && (
                        <audio
                          autoPlay
                          playsInline
                          ref={(el) => {
                            if (el && peer.stream && el.srcObject !== peer.stream) {
                              el.srcObject = peer.stream;
                            }
                          }}
                        />
                      )}

                      {hasLiveVideo && peer.stream ? (
                        <video
                          autoPlay
                          muted
                          playsInline
                          ref={(el) => {
                            if (el && peer.stream && el.srcObject !== peer.stream) {
                              el.srcObject = peer.stream;
                            }
                          }}
                          className="meet-video-element"
                          style={{ transform: 'none' }}
                        />
                      ) : (
                        <div className="meet-video-avatar-fallback">
                          <div className="meet-avatar-circle">
                            {peer.name.charAt(0).toUpperCase()}
                          </div>
                          <span style={{ fontSize: '14px', color: '#94A3B8' }}>
                            {peer.stream ? 'Camera Off' : 'Connecting...'}
                          </span>
                        </div>
                      )}

                      {/* Host Moderation Controls on Remote Tiles */}
                      {isHost && (
                        <div className="meet-tile-host-actions">
                          <button
                            type="button"
                            onClick={() => handleHostMutePeer(peer.peerId)}
                            className="meet-host-action-btn"
                            title={`Mute ${peer.name}`}
                          >
                            <MicOff size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleHostKickPeer(peer.peerId)}
                            className="meet-host-action-btn"
                            title={`Remove ${peer.name} from meeting`}
                          >
                            <UserX size={14} />
                          </button>
                        </div>
                      )}

                      <div className="meet-tile-tag">
                        <div className="meet-waveform-ring" />
                        <span>{peer.name}</span>
                        {peer.isHost && <Crown size={11} color="#FCD34D" />}
                        {peer.isMicOn === false ? (
                          <MicOff size={12} color="#EF4444" />
                        ) : (
                          <Mic size={12} color="#10B981" />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              /* Jitsi Iframe Container */
              <div className="meet-jitsi-wrapper">
                <JitsiMeeting
                  domain="meet.jit.si"
                  roomName={`autosync-${meetingId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)}`}
                  configOverwrite={{
                    startWithAudioMuted: false,
                    startWithVideoMuted: false,
                    disableModeratorIndicator: true,
                    prejoinPageEnabled: false,
                  }}
                  userInfo={{
                    displayName: userName,
                    email: 'rajiv.chaurasiya23@vit.edu',
                  }}
                  getIFrameRef={(ref) => {
                    ref.style.width = '100%';
                    ref.style.height = '100%';
                    ref.style.border = 'none';
                  }}
                />
              </div>
            )}

            {/* Clean Bottom Caption Bar — ONLY shown when Captions (CC) is clicked ON */}
            {callMode === 'native' && showCaptions && (() => {
              const activePeerInterim = Object.values(peerInterims)[0];
              const lastTurn = transcripts[transcripts.length - 1];
              const speakerLabel = interimText
                ? userName
                : activePeerInterim
                  ? activePeerInterim.name
                  : lastTurn?.speaker;
              const captionText = interimText
                ? interimText
                : activePeerInterim
                  ? activePeerInterim.text
                  : lastTurn?.text;

              return (
                <div className="meet-caption-dock">
                  <Captions size={15} color="#818CF8" style={{ flexShrink: 0, alignSelf: 'center' }} />
                  {captionText ? (
                    <>
                      <span className="meet-subtitle-speaker">{speakerLabel}:</span>
                      <span>{captionText}</span>
                    </>
                  ) : (
                    <span style={{ color: '#94A3B8' }}>Listening for speech...</span>
                  )}
                </div>
              );
            })()}

            {/* Solo Invite Pill (Shows if alone in the room) */}
            {callMode === 'native' && totalPeers === 1 && (
              <div
                className="meet-solo-invite-bar"
                onClick={handleCopyLink}
                title="Click to copy invite link"
              >
                <Share2 size={14} color="#818CF8" />
                <span>
                  {copied
                    ? '✨ Meeting link copied to clipboard! Send to your team.'
                    : 'Invite teammates (up to 5-6 people) • Click to copy link'}
                </span>
              </div>
            )}
          </div>

          {/* Controls Bar (Native Mode only — Jitsi provides its own built-in toolbar) */}
          {callMode === 'native' && (
            <div className="meet-controls-bar">
              <button
                type="button"
                onClick={toggleMic}
                className={`meet-control-btn ${!isMicOn ? 'off' : ''}`}
                title={isMicOn ? 'Mute Microphone' : 'Unmute Microphone'}
              >
                {isMicOn ? <Mic size={18} /> : <MicOff size={18} />}
              </button>

              <button
                type="button"
                onClick={toggleVideo}
                className={`meet-control-btn ${!isVideoOn ? 'off' : ''}`}
                title={isVideoOn ? 'Turn Camera Off' : 'Turn Camera On'}
              >
                {isVideoOn ? <Video size={18} /> : <VideoOff size={18} />}
              </button>

              <button
                type="button"
                onClick={toggleScreenShare}
                className={`meet-control-btn ${isScreenSharing ? 'off' : ''}`}
                title={isScreenSharing ? 'Stop Screen Share' : 'Share Screen'}
              >
                <MonitorUp size={18} />
              </button>

              <button
                type="button"
                onClick={handleToggleCaptions}
                className={`meet-control-btn ${showCaptions ? 'cc-active' : ''}`}
                title={showCaptions ? 'Hide Live Captions' : 'Show Live Captions (CC)'}
              >
                <Captions size={18} />
              </button>

              <button
                type="button"
                onClick={handleCopyLink}
                className="meet-control-btn"
                title="Copy Room Link to Invite"
              >
                {copied ? <Check size={18} color="#10B981" /> : <Copy size={18} />}
              </button>

              <button
                type="button"
                onClick={() => setIsSidebarOpen(!isSidebarOpen)}
                className={`meet-control-btn ${!isSidebarOpen ? 'off' : ''}`}
                title="Toggle Meeting Chat & Captions Sidebar"
              >
                <MessageSquare size={18} />
              </button>

              {isHost ? (
                <div className="meet-end-menu-wrap">
                  {showEndMenu && (
                    <div className="meet-end-menu">
                      <button
                        type="button"
                        onClick={handleEndAndSummarize}
                        disabled={isSummarizing}
                        className="meet-end-menu-btn danger"
                      >
                        <Sparkles size={14} />
                        <span>End Meeting for All &amp; Summarize</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleLeaveCallOnly}
                        className="meet-end-menu-btn"
                      >
                        <LogOut size={14} />
                        <span>Just Leave Call</span>
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowEndMenu((prev) => !prev)}
                    disabled={isSummarizing}
                    className="meet-control-btn leave"
                    title="End Meeting or Leave Call"
                  >
                    <PhoneOff size={18} />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={handleLeaveCallOnly}
                  className="meet-control-btn leave"
                  title="Leave Call"
                >
                  <PhoneOff size={18} />
                </button>
              )}
            </div>
          )}
        </div>

        {/* Right Meeting Chat & Optional Captions Sidebar (Native Mode only — Jitsi has its own built-in chat) */}
        {callMode === 'native' && isSidebarOpen && (
          <aside className="meet-sidebar">
            <div className="meet-sidebar-header">
              <div className="meet-sidebar-tabs">
                <button
                  type="button"
                  onClick={() => setSidebarTab('chat')}
                  className={`meet-sidebar-tab-btn ${sidebarTab === 'chat' ? 'active' : ''}`}
                >
                  <MessageSquare size={13} />
                  <span>Meeting Chat ({chatMessages.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSidebarTab('captions');
                    setShowCaptions(true);
                  }}
                  className={`meet-sidebar-tab-btn ${sidebarTab === 'captions' ? 'active' : ''}`}
                >
                  <Captions size={13} />
                  <span>Captions</span>
                </button>
              </div>
              <span className="meet-lines-counter" title="Background AI audio capture status">
                {sttMode === 'muted' ? 'Muted' : 'AI Active'}
              </span>
            </div>

            {/* Audio Source & Live STT Engine Health Bar (shown when viewing Captions or reconnecting/error) */}
            {callMode === 'native' && (sidebarTab === 'captions' || sttMode === 'error' || sttMode === 'reconnecting') && (
              <div className="meet-stt-bar">
                <div className="meet-stt-status-row">
                  <span className={`meet-stt-badge ${sttMode}`} title={sttError || sttLabel}>
                    <Volume2 size={12} />
                    <span>{sttLabel}</span>
                  </span>
                  <button
                    type="button"
                    onClick={restartSTT}
                    className="meet-stt-retry-btn"
                    title="Reconnect live transcription engine"
                  >
                    <RefreshCw size={11} />
                    <span>Reconnect</span>
                  </button>
                </div>

                {audioDevices.length > 0 && (
                  <div className="meet-mic-select-wrap" title="Select active microphone input">
                    <Mic size={12} color={isMicOn ? '#10B981' : '#EF4444'} />
                    <select
                      value={selectedMicId}
                      onChange={(e) => handleSwitchMic(e.target.value)}
                      className="meet-mic-select"
                      aria-label="Select Microphone Input"
                    >
                      {audioDevices.map((dev, idx) => (
                        <option key={dev.deviceId || idx} value={dev.deviceId}>
                          {dev.label || `Microphone ${idx + 1}`}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {sttError && (
                  <span style={{ fontSize: '11px', color: '#FBBF24' }}>{sttError}</span>
                )}
              </div>
            )}

            <div className="meet-transcripts-feed">
              {sidebarTab === 'chat' ? (
                chatMessages.length === 0 ? (
                  <div className="meet-empty-transcript">
                    <div style={{ width: 42, height: 42, borderRadius: '50%', background: '#171B26', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <MessageSquare size={20} color="#818CF8" />
                    </div>
                    <span style={{ fontSize: '13px', fontWeight: 600, color: '#E2E8F0' }}>
                      In-Call Meeting Chat
                    </span>
                    <p style={{ fontSize: '12px', margin: 0, lineHeight: 1.5 }}>
                      Messages sent here are visible to everyone in the room. Speech is recorded quietly in the background for AI Summary.
                    </p>
                  </div>
                ) : (
                  chatMessages.map((msg) => (
                    <div key={msg.id} className={`meet-transcript-card ${msg.isSelf ? 'self' : ''}`}>
                      <div className="meet-card-meta">
                        <span className={`meet-card-speaker ${!msg.isSelf ? 'other' : ''}`}>
                          {msg.sender}
                        </span>
                        <span className="meet-card-time">{msg.timestamp}</span>
                      </div>
                      <p className="meet-card-text">{msg.text}</p>
                    </div>
                  ))
                )
              ) : (
                <>
                  {transcripts.length === 0 && !interimText && Object.keys(peerInterims).length === 0 ? (
                    <div className="meet-empty-transcript">
                      <div style={{ width: 42, height: 42, borderRadius: '50%', background: '#171B26', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <Captions size={20} color="#818CF8" />
                      </div>
                      <span style={{ fontSize: '13px', fontWeight: 600, color: '#E2E8F0' }}>
                        Live Captions Enabled
                      </span>
                      <p style={{ fontSize: '12px', margin: 0, lineHeight: 1.5 }}>
                        Speak naturally. Live speech captions will appear here and along the bottom of your video screen.
                      </p>
                    </div>
                  ) : (
                    <>
                      {(() => {
                        const lastLine = transcripts[transcripts.length - 1];
                        const selfMergedIntoLast =
                          Boolean(interimText) &&
                          Boolean(lastLine) &&
                          lastLine.speaker.trim().toLowerCase() === userName.trim().toLowerCase();

                        const unmergedPeerInterims = Object.entries(peerInterims).filter(([, data]) => {
                          if (!lastLine) return true;
                          return lastLine.speaker.trim().toLowerCase() !== data.name.trim().toLowerCase();
                        });

                        return (
                          <>
                            {transcripts.map((t, idx) => {
                              const isLast = idx === transcripts.length - 1;
                              const matchingPeerInterim = isLast
                                ? Object.values(peerInterims).find(
                                    (p) => p.name.trim().toLowerCase() === t.speaker.trim().toLowerCase()
                                  )?.text
                                : undefined;
                              const activeInlineText = isLast
                                ? selfMergedIntoLast
                                  ? interimText
                                  : matchingPeerInterim
                                : undefined;

                              return (
                                <div
                                  key={t.id}
                                  className={`meet-transcript-card ${t.isSelf ? 'self' : ''} ${
                                    activeInlineText ? 'interim' : ''
                                  }`}
                                >
                                  <div className="meet-card-meta">
                                    <span className={`meet-card-speaker ${!t.isSelf ? 'other' : ''}`}>
                                      {t.speaker}
                                    </span>
                                    {activeInlineText ? (
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                        <span className="meet-card-live-dot" />
                                        <span className="meet-live-typing-badge">speaking live</span>
                                      </div>
                                    ) : (
                                      <span className="meet-card-time">{t.timestamp}</span>
                                    )}
                                  </div>
                                  <p className="meet-card-text">
                                    {t.text}
                                    {activeInlineText && (
                                      <span className="meet-interim-inline">
                                        {' '}
                                        {activeInlineText}
                                        <span className="meet-cursor-pulse">▌</span>
                                      </span>
                                    )}
                                  </p>
                                </div>
                              );
                            })}

                            {interimText && !selfMergedIntoLast && (
                              <div className="meet-transcript-card self interim">
                                <div className="meet-card-meta">
                                  <span className="meet-card-speaker">{userName}</span>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                    <span className="meet-card-live-dot" />
                                    <span className="meet-live-typing-badge">speaking live</span>
                                  </div>
                                </div>
                                <p className="meet-card-text">
                                  {interimText}
                                  <span className="meet-cursor-pulse">▌</span>
                                </p>
                              </div>
                            )}

                            {unmergedPeerInterims.map(([pId, data]) => (
                              <div key={pId} className="meet-transcript-card interim">
                                <div className="meet-card-meta">
                                  <span className="meet-card-speaker other">{data.name}</span>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                    <span className="meet-card-live-dot" />
                                    <span className="meet-live-typing-badge">speaking live</span>
                                  </div>
                                </div>
                                <p className="meet-card-text">
                                  {data.text}
                                  <span className="meet-cursor-pulse">▌</span>
                                </p>
                              </div>
                            ))}
                          </>
                        );
                      })()}
                    </>
                  )}
                </>
              )}
              <div ref={feedEndRef} style={{ height: 1 }} />
            </div>

            {sidebarTab === 'chat' && (
              <form onSubmit={handleSendChat} className="meet-chat-composer">
                <input
                  type="text"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  placeholder="Send a message to everyone..."
                  className="meet-chat-input"
                />
                <button
                  type="submit"
                  disabled={!chatInput.trim()}
                  className="meet-chat-send-btn"
                  title="Send message"
                >
                  <Send size={15} />
                </button>
              </form>
            )}

            <div className="meet-sidebar-footer">
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <CheckCircle2 size={13} color="#10B981" />
                <span>Syncs to Jira & Slack</span>
              </span>
              {isHost ? (
                <button
                  type="button"
                  onClick={handleEndAndSummarize}
                  disabled={isSummarizing}
                  style={{ background: 'none', border: 'none', color: '#10B981', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                >
                  End &rarr;
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleLeaveCallOnly}
                  style={{ background: 'none', border: 'none', color: '#94A3B8', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                >
                  Leave &rarr;
                </button>
              )}
            </div>
          </aside>
        )}
      </div>

      {/* Full-Studio Summarizing Loader Overlay */}
      {isSummarizing && (
        <div className="meet-summarizing-overlay" role="status" aria-live="polite">
          <div className="meet-summarizing-card">
            <div className="meet-summarizing-spinner" />
            <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 700, color: '#F8FAFC' }}>
              Generating Meeting Intelligence...
            </h2>
            <p style={{ margin: 0, fontSize: '13px', color: '#94A3B8', lineHeight: 1.5 }}>
              Extracting decisions, action items, and broadcasting recap to Slack before opening your meeting summary.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
