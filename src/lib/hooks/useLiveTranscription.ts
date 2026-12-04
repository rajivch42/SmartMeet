'use client';

import { useEffect, useRef, useState, useCallback } from 'react';

export type STTMode =
  | 'connecting'
  | 'gemini-live'
  | 'browser-stt'
  | 'reconnecting'
  | 'muted'
  | 'error';

export interface UseLiveTranscriptionOptions {
  stream: MediaStream | null;
  isMicOn: boolean;
  speakerName: string;
  enabled: boolean;
  onFinalLine: (line: { speaker: string; text: string }) => void;
  onInterimText: (text: string) => void;
}

export interface UseLiveTranscriptionResult {
  sttMode: STTMode;
  sttLabel: string;
  sttError: string | null;
  restartSTT: () => void;
}

const TARGET_SAMPLE_RATE = 16000;
const VAD_ENERGY_THRESHOLD = 0.012;
const SILENCE_FINALIZE_MS = 1100;

/**
 * Downsamples a Float32 audio buffer from inputRate to 16kHz 16-bit signed PCM.
 */
function downsampleToInt16(input: Float32Array, inputRate: number): Int16Array {
  if (inputRate === TARGET_SAMPLE_RATE) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  const ratio = inputRate / TARGET_SAMPLE_RATE;
  const newLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(newLength);

  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < newLength) {
    const nextOffsetBuffer = Math.min(input.length, Math.round((offsetResult + 1) * ratio));
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += input[i];
      count++;
    }
    const sample = count > 0 ? accum / count : 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[offsetResult] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return out;
}

function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + chunkSize)));
  }
  return btoa(binary);
}

function computeRms(input: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < input.length; i++) {
    sum += input[i] * input[i];
  }
  return Math.sqrt(sum / Math.max(1, input.length));
}

const PCM_WORKLET_CODE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel && channel.length > 0) {
      this.port.postMessage(new Float32Array(channel));
    }
    return true;
  }
}
registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
`;

/**
 * Single-mic hybrid speech-to-text hook.
 * Primary: Gemini Live API (`gemini-3.5-transcribe-live`) consuming PCM audio directly from `stream`.
 * Fallback: Fixed Web Speech API (`SpeechRecognition`) with index-based deduplication & safe watchdog backoff.
 */
export function useLiveTranscription({
  stream,
  isMicOn,
  speakerName,
  enabled,
  onFinalLine,
  onInterimText,
}: UseLiveTranscriptionOptions): UseLiveTranscriptionResult {
  const [enginePreference, setEnginePreference] = useState<'gemini' | 'browser'>('gemini');
  const [sttMode, setSttMode] = useState<STTMode>('connecting');
  const [sttError, setSttError] = useState<string | null>(null);
  const [restartNonce, setRestartNonce] = useState(0);

  // Keep latest callbacks/props in refs to prevent tearing down sockets on state renders
  const onFinalLineRef = useRef(onFinalLine);
  onFinalLineRef.current = onFinalLine;
  const onInterimTextRef = useRef(onInterimText);
  onInterimTextRef.current = onInterimText;
  const speakerNameRef = useRef(speakerName);
  speakerNameRef.current = speakerName;
  const isMicOnRef = useRef(isMicOn);
  isMicOnRef.current = isMicOn;

  const lastFinalNormalizedRef = useRef<string>('');
  const lastFinalTimestampRef = useRef<number>(0);

  const emitFinal = useCallback((rawText: string) => {
    const clean = rawText.replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 2) return;

    const now = Date.now();
    const normalized = clean.toLowerCase();
    // Guard against duplicate consecutive segments within 3 seconds
    if (lastFinalNormalizedRef.current === normalized && now - lastFinalTimestampRef.current < 3000) {
      return;
    }

    lastFinalNormalizedRef.current = normalized;
    lastFinalTimestampRef.current = now;

    onInterimTextRef.current('');
    onFinalLineRef.current({
      speaker: speakerNameRef.current,
      text: clean,
    });
  }, []);

  const restartSTT = useCallback(() => {
    setSttError(null);
    setEnginePreference('gemini');
    setRestartNonce((n) => n + 1);
  }, []);

  // Mute-aware display state
  useEffect(() => {
    if (!enabled) return;
    if (!isMicOn) {
      onInterimTextRef.current('');
      setSttMode('muted');
    } else if (sttMode === 'muted') {
      setSttMode(enginePreference === 'gemini' ? 'gemini-live' : 'browser-stt');
    }
  }, [isMicOn, enabled, enginePreference, sttMode]);

  // ------------------------------------------------------------------
  // ENGINE 1 (PRIMARY): Gemini Live Transcription over Ephemeral Token
  // ------------------------------------------------------------------
  useEffect(() => {
    if (!enabled || enginePreference !== 'gemini' || !stream) return;

    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) return;

    let cancelled = false;
    let ws: WebSocket | null = null;
    let audioCtx: AudioContext | null = null;
    let sourceNode: MediaStreamAudioSourceNode | null = null;
    let workletNode: AudioWorkletNode | null = null;
    let scriptNode: ScriptProcessorNode | null = null;
    let muteGain: GainNode | null = null;
    let workletBlobUrl: string | null = null;
    let silenceTimer: ReturnType<typeof setTimeout> | null = null;
    let setupComplete = false;
    let isCurrentlySpeaking = false;

    const cleanupAudio = () => {
      if (silenceTimer) {
        clearTimeout(silenceTimer);
        silenceTimer = null;
      }
      try {
        workletNode?.disconnect();
        scriptNode?.disconnect();
        sourceNode?.disconnect();
        muteGain?.disconnect();
      } catch {}
      if (workletBlobUrl) {
        URL.revokeObjectURL(workletBlobUrl);
        workletBlobUrl = null;
      }
      if (audioCtx && audioCtx.state !== 'closed') {
        audioCtx.close().catch(() => {});
      }
    };

    const startGeminiLive = async () => {
      setSttMode(isMicOnRef.current ? 'connecting' : 'muted');
      setSttError(null);

      try {
        const tokenRes = await fetch('/api/gemini/live-token', { method: 'POST' });
        const tokenJson = await tokenRes.json();

        if (!tokenRes.ok || !tokenJson?.success || !tokenJson?.data?.token) {
          throw new Error(tokenJson?.error?.message || 'Gemini Live token unavailable');
        }

        if (cancelled) return;

        const token = tokenJson.data.token as string;
        const model = (tokenJson.data.model as string) || 'models/gemini-3.5-transcribe-live';
        const wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(token)}`;

        ws = new WebSocket(wsUrl);

        ws.onopen = () => {
          if (cancelled || !ws) return;
          const setupMessage = {
            setup: {
              model,
              generationConfig: {
                responseModalities: ['TEXT'],
              },
              inputAudioTranscription: {
                languageCodes: [],
              },
            },
          };
          ws.send(JSON.stringify(setupMessage));
        };

        ws.onmessage = async (event: MessageEvent) => {
          if (cancelled) return;
          try {
            const rawText =
              typeof event.data === 'string'
                ? event.data
                : event.data instanceof Blob
                  ? await event.data.text()
                  : new TextDecoder().decode(event.data);

            const msg = JSON.parse(rawText);

            if (msg.setupComplete && !setupComplete) {
              setupComplete = true;
              setSttMode(isMicOnRef.current ? 'gemini-live' : 'muted');
              await startAudioPipeline();
              return;
            }

            const serverContent = msg.serverContent;
            if (!serverContent) return;

            if (serverContent.interimInputTranscription?.text !== undefined) {
              const interim = serverContent.interimInputTranscription.text.trim();
              if (interim && isMicOnRef.current) {
                onInterimTextRef.current(interim);
              }
            }

            if (serverContent.inputTranscription?.text !== undefined) {
              const finalText = serverContent.inputTranscription.text.trim();
              if (finalText) {
                emitFinal(finalText);
              }
            }
          } catch (parseErr) {
            console.warn('[GEMINI_LIVE_STT] Message parse warning:', parseErr);
          }
        };

        ws.onerror = () => {
          if (cancelled) return;
          console.warn('[GEMINI_LIVE_STT] WebSocket error — switching to Browser STT fallback.');
          cleanupAudio();
          setEnginePreference('browser');
        };

        ws.onclose = (ev) => {
          if (cancelled) return;
          cleanupAudio();
          if (setupComplete && ev.code === 1000) {
            // Normal session expiration (~10m window): silently mint fresh token and continue
            setRestartNonce((n) => n + 1);
            return;
          }
          console.warn('[GEMINI_LIVE_STT] WebSocket closed unexpectedly:', ev.code, ev.reason);
          // Fall back cleanly to fixed Browser SpeechRecognition so captions keep running
          setEnginePreference('browser');
        };
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : 'Gemini Live unavailable';
        console.warn('[GEMINI_LIVE_STT] Falling back to Browser STT:', msg);
        setEnginePreference('browser');
      }
    };

    const handlePcmFrame = (floatSamples: Float32Array, sampleRate: number) => {
      if (cancelled || !ws || ws.readyState !== WebSocket.OPEN || !setupComplete) return;
      if (!isMicOnRef.current) {
        if (isCurrentlySpeaking) {
          isCurrentlySpeaking = false;
          ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
        }
        return;
      }

      const rms = computeRms(floatSamples);
      if (rms > VAD_ENERGY_THRESHOLD) {
        isCurrentlySpeaking = true;
        if (silenceTimer) {
          clearTimeout(silenceTimer);
          silenceTimer = null;
        }
      } else if (isCurrentlySpeaking && !silenceTimer) {
        silenceTimer = setTimeout(() => {
          silenceTimer = null;
          if (ws && ws.readyState === WebSocket.OPEN && isCurrentlySpeaking) {
            isCurrentlySpeaking = false;
            ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
          }
        }, SILENCE_FINALIZE_MS);
      }

      const pcm16 = downsampleToInt16(floatSamples, sampleRate);
      const base64 = int16ToBase64(pcm16);

      ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              data: base64,
              mimeType: 'audio/pcm;rate=16000',
            },
          },
        })
      );
    };

    const startAudioPipeline = async () => {
      if (cancelled) return;
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('AudioContext not supported');
      }

      audioCtx = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE });
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }

      // Clone audio track so closing this AudioContext never affects WebRTC peer tracks
      const clonedAudioStream = new MediaStream([audioTracks[0].clone()]);
      sourceNode = audioCtx.createMediaStreamSource(clonedAudioStream);

      muteGain = audioCtx.createGain();
      muteGain.gain.value = 0;

      // Buffer ~2048 samples (~128ms @ 16kHz) before sending over WebSocket
      let accumulator: number[] = [];
      const flushChunk = (samples: Float32Array, rate: number) => {
        for (let i = 0; i < samples.length; i++) {
          accumulator.push(samples[i]);
        }
        const threshold = Math.max(1024, Math.round(rate * 0.12));
        if (accumulator.length >= threshold) {
          const batch = new Float32Array(accumulator);
          accumulator = [];
          handlePcmFrame(batch, rate);
        }
      };

      if (audioCtx.audioWorklet) {
        try {
          const blob = new Blob([PCM_WORKLET_CODE], { type: 'application/javascript' });
          workletBlobUrl = URL.createObjectURL(blob);
          await audioCtx.audioWorklet.addModule(workletBlobUrl);
          if (cancelled) return;

          workletNode = new AudioWorkletNode(audioCtx, 'pcm-capture-processor');
          workletNode.port.onmessage = (ev) => {
            if (ev.data instanceof Float32Array && audioCtx) {
              flushChunk(ev.data, audioCtx.sampleRate);
            }
          };
          sourceNode.connect(workletNode);
          workletNode.connect(muteGain);
          muteGain.connect(audioCtx.destination);
          return;
        } catch (workletErr) {
          console.warn('[GEMINI_LIVE_STT] AudioWorklet fallback to ScriptProcessor:', workletErr);
        }
      }

      // Legacy fallback for browsers without AudioWorklet
      scriptNode = audioCtx.createScriptProcessor(2048, 1, 1);
      scriptNode.onaudioprocess = (ev) => {
        if (audioCtx) {
          const channel = ev.inputBuffer.getChannelData(0);
          flushChunk(new Float32Array(channel), audioCtx.sampleRate);
        }
      };
      sourceNode.connect(scriptNode);
      scriptNode.connect(muteGain);
      muteGain.connect(audioCtx.destination);
    };

    startGeminiLive();

    return () => {
      cancelled = true;
      cleanupAudio();
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.close(1000, 'Session ended');
        } catch {}
      }
    };
  }, [enabled, enginePreference, stream, restartNonce, emitFinal]);

  // ------------------------------------------------------------------
  // ENGINE 2 (FALLBACK): Fixed Web Speech API (Zero forced stop, safe watchdog)
  // ------------------------------------------------------------------
  useEffect(() => {
    if (!enabled || enginePreference !== 'browser') return;

    const SpeechRecognitionCtor =
      (window as unknown as { SpeechRecognition?: any; webkitSpeechRecognition?: any }).SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: any }).webkitSpeechRecognition;

    if (!SpeechRecognitionCtor) {
      setSttMode('error');
      setSttError('Speech recognition not supported in this browser.');
      return;
    }

    let isMounted = true;
    let restartTimer: ReturnType<typeof setTimeout> | null = null;
    let consecutiveErrors = 0;
    let committedUpToIndex = -1;
    let latestInterim = '';

    const recognition = new SpeechRecognitionCtor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'en-IN';

    const scheduleRestart = (delayMs: number) => {
      if (!isMounted) return;
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = setTimeout(() => {
        if (!isMounted || !isMicOnRef.current) return;
        try {
          committedUpToIndex = -1;
          recognition.start();
          setSttMode('browser-stt');
          setSttError(null);
        } catch (err) {
          consecutiveErrors++;
          const nextDelay = Math.min(4000, 600 * Math.pow(1.5, consecutiveErrors));
          scheduleRestart(nextDelay);
        }
      }, delayMs);
    };

    recognition.onstart = () => {
      if (!isMounted) return;
      consecutiveErrors = 0;
      committedUpToIndex = -1;
      setSttMode(isMicOnRef.current ? 'browser-stt' : 'muted');
      setSttError(null);
    };

    recognition.onresult = (event: any) => {
      if (!isMounted || !isMicOnRef.current) return;

      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const transcript = result[0]?.transcript || '';

        if (result.isFinal) {
          // Commit each finalized result slot strictly once
          if (i > committedUpToIndex) {
            committedUpToIndex = i;
            latestInterim = '';
            emitFinal(transcript);
          }
        } else if (i > committedUpToIndex) {
          interim += transcript;
        }
      }

      const trimmedInterim = interim.trim();
      latestInterim = trimmedInterim;
      onInterimTextRef.current(trimmedInterim);
    };

    recognition.onerror = (e: any) => {
      if (!isMounted) return;
      if (e.error === 'no-speech') {
        return;
      }
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        setSttMode('error');
        setSttError('Microphone speech permission blocked by browser.');
        return;
      }

      consecutiveErrors++;
      setSttMode('reconnecting');
      setSttError(`Speech engine recovering (${e.error})...`);
    };

    recognition.onend = () => {
      if (!isMounted) return;

      // Flush unfinalized tail only when browser cleanly closes session
      if (latestInterim && latestInterim.length > 2) {
        emitFinal(latestInterim);
        latestInterim = '';
      }

      if (!isMicOnRef.current) {
        setSttMode('muted');
        return;
      }

      const backoff = consecutiveErrors > 0 ? Math.min(3500, 500 * Math.pow(1.5, consecutiveErrors)) : 350;
      setSttMode('reconnecting');
      scheduleRestart(backoff);
    };

    if (isMicOnRef.current) {
      try {
        recognition.start();
        setSttMode('browser-stt');
      } catch {
        scheduleRestart(500);
      }
    } else {
      setSttMode('muted');
    }

    return () => {
      isMounted = false;
      if (restartTimer) clearTimeout(restartTimer);
      recognition.onend = null;
      recognition.onerror = null;
      recognition.onresult = null;
      try {
        recognition.stop();
      } catch {}
    };
  }, [enabled, enginePreference, isMicOn, restartNonce, emitFinal]);

  const sttLabel =
    sttMode === 'gemini-live'
      ? 'Gemini Live Audio'
      : sttMode === 'browser-stt'
        ? 'Browser Speech STT'
        : sttMode === 'connecting'
          ? 'Connecting STT...'
          : sttMode === 'reconnecting'
            ? 'Reconnecting Mic...'
            : sttMode === 'muted'
              ? 'Mic Muted'
              : 'STT Error';

  return {
    sttMode,
    sttLabel,
    sttError,
    restartSTT,
  };
}
