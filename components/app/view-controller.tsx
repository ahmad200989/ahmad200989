'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTheme } from 'next-themes';
import { DisconnectReason, RoomEvent, Track } from 'livekit-client';
import { AnimatePresence, motion } from 'motion/react';
import { toast } from 'sonner';
import { useAgent, useRoomContext, useSessionContext } from '@livekit/components-react';
import { AgentSessionView_01 } from '@/components/agents-ui/blocks/agent-session-view-01';
import { WelcomeView } from '@/components/app/welcome-view';
import {
  attachMicEnergyProbe,
  detachMicEnergyProbe,
  getMicPeakLevel,
  isMicEnergyProbeSuspended,
  isMicOperationInFlight,
  isMicrophoneMutedByUser,
  resumeMicEnergyProbe,
  runMicOperation,
  sampleMicEnergy,
  setMicrophoneMutedByUser,
} from '@/lib/agents-ui/mic-health';
import {
  requestSessionRecovery,
  setSessionRecoveryHandler,
} from '@/lib/agents-ui/session-recovery';

const MotionWelcomeView = motion.create(WelcomeView);
const MotionSessionView = motion.create(AgentSessionView_01);

const VIEW_MOTION_PROPS = {
  variants: {
    visible: {
      opacity: 1,
    },
    hidden: {
      opacity: 0,
    },
  },
  initial: 'hidden',
  animate: 'visible',
  exit: 'hidden',
  transition: {
    duration: 0.5,
    ease: 'linear',
  },
};

// A cold Gemini Live provider can stall the event loop with SSL setup and
// still connect normally. Keep the UI alive long enough for that first turn.
const START_CALL_TIMEOUT_MS = 60_000;
const MAX_AUTO_RESTARTS = 5;
const RECOVERY_TOPIC = 'jarvis_recovery';

interface ViewControllerProps {
  isVideoInputSupported: boolean;
}

export function ViewController({ isVideoInputSupported }: ViewControllerProps) {
  const { isConnected, start, end } = useSessionContext();
  const room = useRoomContext();
  const agent = useAgent();
  const { resolvedTheme } = useTheme();
  const [isStarting, setIsStarting] = useState(false);
  const restartAttemptsRef = useRef(0);
  const isRestartingRef = useRef(false);
  const probedTrackRef = useRef<MediaStreamTrack | null>(null);
  const sampleCountRef = useRef(0);

  const ensureEnergyProbe = useCallback((mediaTrack: MediaStreamTrack) => {
    if (probedTrackRef.current === mediaTrack) return;
    attachMicEnergyProbe(mediaTrack);
    probedTrackRef.current = mediaTrack;
  }, []);

  /**
   * Acquire a genuinely live microphone track.
   *
   * Only an ENDED or missing MediaStreamTrack is unpublished: unpublishing a
   * live track (with stop=true) stops the device and is the fastest way to make
   * a working call permanently deaf. When a live publication already exists,
   * setMicrophoneEnabled(true) simply unmutes it, so we never pass device
   * constraints that livekit-client would ignore anyway.
   */
  const forceMicrophoneOn = useCallback(async () => {
    const publication = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    const mediaTrack = publication?.track?.mediaStreamTrack;

    if (publication?.track && (!mediaTrack || mediaTrack.readyState === 'ended')) {
      await room.localParticipant.unpublishTrack(publication.track, true).catch(() => {});
    }

    await room.localParticipant.setMicrophoneEnabled(true, undefined, { preConnectBuffer: false });

    const healthyPublication = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    const healthyMediaTrack = healthyPublication?.track?.mediaStreamTrack;
    if (
      !healthyPublication ||
      !healthyMediaTrack ||
      healthyMediaTrack.readyState !== 'live' ||
      !room.localParticipant.isMicrophoneEnabled
    ) {
      throw new Error('The microphone is still not live after reconnecting it');
    }
    ensureEnergyProbe(healthyMediaTrack);
  }, [ensureEnergyProbe, room]);

  /**
   * Safe health check: re-acquire only when the track is actually ended or
   * missing. A live-but-quiet track is healthy. Never sample audio energy here
   * to decide that the mic is dead (see mic-health.ts).
   */
  const recoverMicrophoneIfNeeded = useCallback(async () => {
    // A deliberate mute is a user choice, not a fault. The agent-side watchdog
    // also disarms while the publication is muted, so nothing should fight it.
    if (isMicrophoneMutedByUser()) return;
    const publication = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    const mediaTrack = publication?.track?.mediaStreamTrack;
    if (
      publication &&
      mediaTrack &&
      mediaTrack.readyState === 'live' &&
      room.localParticipant.isMicrophoneEnabled &&
      !publication.isMuted
    ) {
      ensureEnergyProbe(mediaTrack);
      return;
    }
    // A publication can be muted even while the participant reports the mic
    // as enabled. setMicrophoneEnabled(true) unmutes that same track without
    // stopping the device.
    await forceMicrophoneOn();
  }, [ensureEnergyProbe, forceMicrophoneOn, room]);

  const handleMicFailure = useCallback((error: unknown, title: string) => {
    toast.error(title, {
      description: error instanceof Error ? error.message : String(error),
      duration: 8_000,
    });
  }, []);

  useEffect(() => {
    if (!isConnected) return;

    const handleDeviceError = (error: Error) => {
      toast.error('Microphone problem', {
        description: error.message || 'Check that a working microphone is connected and allowed.',
        duration: 10_000,
      });
    };
    const handleReconnected = () => {
      void runMicOperation(recoverMicrophoneIfNeeded).catch((error: unknown) =>
        handleMicFailure(error, 'Could not restore microphone')
      );
    };

    room.on(RoomEvent.MediaDevicesError, handleDeviceError);
    room.on(RoomEvent.Reconnected, handleReconnected);
    return () => {
      room.off(RoomEvent.MediaDevicesError, handleDeviceError);
      room.off(RoomEvent.Reconnected, handleReconnected);
    };
  }, [handleMicFailure, isConnected, recoverMicrophoneIfNeeded, room]);

  useEffect(() => {
    if (!isConnected) return;

    const interval = window.setInterval(() => {
      if (isMicOperationInFlight()) return;
      void runMicOperation(recoverMicrophoneIfNeeded).catch((error: unknown) =>
        handleMicFailure(error, 'Could not restart microphone')
      );
    }, 3000);

    return () => window.clearInterval(interval);
  }, [handleMicFailure, isConnected, recoverMicrophoneIfNeeded]);

  // Passive level sampling for diagnostics only. It never triggers a mic reset.
  // Checking the AudioContext state prevents a suspended context (background
  // tab) from being mistaken for a silent microphone in the browser console.
  useEffect(() => {
    if (!isConnected) return;

    const interval = window.setInterval(() => {
      const publication = room.localParticipant.getTrackPublication(Track.Source.Microphone);
      const mediaTrack = publication?.track?.mediaStreamTrack;
      if (!mediaTrack || mediaTrack.readyState !== 'live') return;
      ensureEnergyProbe(mediaTrack);
      sampleMicEnergy();
      sampleCountRef.current += 1;
      if (sampleCountRef.current % 15 === 0) {
        console.warn(
          `[JarvisRecovery] Mic level ${getMicPeakLevel().toFixed(5)}${
            isMicEnergyProbeSuspended() ? ' (probe suspended by Chrome)' : ''
          }`
        );
      }
    }, 1000);

    return () => window.clearInterval(interval);
  }, [ensureEnergyProbe, isConnected, room]);

  useEffect(() => {
    if (isConnected) return;
    detachMicEnergyProbe();
    probedTrackRef.current = null;
  }, [isConnected]);

  // Real browser events, not a timer-gap heuristic: Chrome throttles timers in
  // background tabs, so a gap-based "wake detector" fires constantly when the
  // browser window Jarvis controls takes focus. Visibility/online/devicechange
  // are authoritative signals.
  useEffect(() => {
    if (!isConnected) return;

    const verifyMic = (what: string) => {
      console.info(`[JarvisRecovery] ${what}; verifying microphone and connection`);
      void resumeMicEnergyProbe();
      void runMicOperation(recoverMicrophoneIfNeeded).catch((error: unknown) =>
        handleMicFailure(error, 'Could not restore microphone')
      );
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') verifyMic('Tab became visible');
    };
    const handleDeviceChange = () => verifyMic('Audio device change detected');
    const handleOnline = () => verifyMic('Network back online');

    document.addEventListener('visibilitychange', handleVisibility);
    navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
    window.addEventListener('online', handleOnline);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      navigator.mediaDevices.removeEventListener('devicechange', handleDeviceChange);
      window.removeEventListener('online', handleOnline);
    };
  }, [handleMicFailure, isConnected, recoverMicrophoneIfNeeded]);

  // Recovery messages from the agent. The agent cannot see browser internals;
  // it asks us to verify the mic only when its own frame watchdog sees a real gap.
  useEffect(() => {
    if (!isConnected) return;

    const handleData = (
      payload: Uint8Array,
      _participant: unknown,
      _kind: unknown,
      topic?: string
    ) => {
      if (topic !== RECOVERY_TOPIC) return;
      let message: { type?: string };
      try {
        message = JSON.parse(new TextDecoder().decode(payload)) as { type?: string };
      } catch {
        return;
      }
      if (message.type === 'mic_check' || message.type === 'wake') {
        console.info(`[JarvisRecovery] Agent requested mic re-check (${message.type})`);
        void resumeMicEnergyProbe();
        void runMicOperation(recoverMicrophoneIfNeeded).catch((error: unknown) =>
          handleMicFailure(error, 'Could not restore microphone')
        );
      } else if (message.type === 'session_restarted') {
        toast.success('Jarvis is back', {
          description: 'Recovered the voice session after a connection drop.',
          duration: 3_000,
        });
      }
    };

    room.on(RoomEvent.DataReceived, handleData);
    return () => {
      room.off(RoomEvent.DataReceived, handleData);
    };
  }, [handleMicFailure, isConnected, recoverMicrophoneIfNeeded, room]);

  const handleStartCall = useCallback(
    async (opts?: { quiet?: boolean }): Promise<boolean> => {
      if (isStarting) return false;
      setIsStarting(true);
      const controller = new AbortController();
      const timeout = window.setTimeout(
        () => controller.abort(new Error('Connecting to Jarvis timed out')),
        START_CALL_TIMEOUT_MS
      );

      try {
        console.warn('[JarvisRecovery] Start call pressed');
        setMicrophoneMutedByUser(false);
        await start({
          signal: controller.signal,
          tracks: {
            // Publish with the connection, like the Agent Console and the
            // Session API default. Publishing only after start() lets the
            // agent link the participant before the mic track exists, which
            // can leave the session permanently deaf to the browser.
            microphone: { enabled: true, publishOptions: { preConnectBuffer: true } },
            camera: { enabled: false },
            screenShare: { enabled: false },
          },
        });

        // Attaches the diagnostic probe, and only re-acquires if the SDK did
        // not leave us with a live publication. Never unpublishes a live mic.
        await runMicOperation(recoverMicrophoneIfNeeded);
        const micPublication = room.localParticipant.getTrackPublication(Track.Source.Microphone);
        console.warn(
          `[JarvisRecovery] Call started: micEnabled=${room.localParticipant.isMicrophoneEnabled} ` +
            `micPublished=${Boolean(micPublication)} micMuted=${micPublication?.isMuted ?? 'n/a'}`
        );
        restartAttemptsRef.current = 0;
        return true;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[JarvisRecovery] Start call failed: ${detail}`);
        if (!opts?.quiet) {
          toast.error("Couldn't start the call", {
            description: `Jarvis could not finish connecting. Check your microphone and connection, then press Start call again. ${detail}`,
            duration: 10_000,
          });
        }
        await end().catch(() => {});
        return false;
      } finally {
        window.clearTimeout(timeout);
        setIsStarting(false);
      }
    },
    [end, isStarting, recoverMicrophoneIfNeeded, room, start]
  );

  // Silent auto-reconnect. Triggered only by a real room disconnect or an
  // agent failure, never by a throttled timer or an energy sample.
  const attemptRecovery = useCallback(
    async (reason: string) => {
      if (isRestartingRef.current) return;
      isRestartingRef.current = true;
      try {
        while (restartAttemptsRef.current < MAX_AUTO_RESTARTS) {
          const attempt = restartAttemptsRef.current;
          restartAttemptsRef.current += 1;
          const delay = Math.min(1000 * 2 ** attempt, 16_000);
          toast.info('Reconnecting to Jarvis…', {
            description: `Connection lost (${reason}). Retry ${attempt + 1} of ${MAX_AUTO_RESTARTS}.`,
            duration: 4_000,
          });
          await new Promise((resolve) => window.setTimeout(resolve, delay));
          await end().catch(() => {});
          const ok = await handleStartCall({ quiet: true });
          if (ok) {
            toast.success('Jarvis is back', { duration: 3_000 });
            return;
          }
        }
        toast.error('Could not reconnect to Jarvis', {
          description: 'Press Start call to try again.',
          duration: 10_000,
        });
      } finally {
        isRestartingRef.current = false;
      }
    },
    [end, handleStartCall]
  );

  useEffect(() => {
    setSessionRecoveryHandler((reason) => {
      void attemptRecovery(reason);
    });
    return () => setSessionRecoveryHandler(null);
  }, [attemptRecovery]);

  useEffect(() => {
    const handleDisconnected = (reason?: DisconnectReason) => {
      if (reason === DisconnectReason.CLIENT_INITIATED) return;
      requestSessionRecovery('connection-lost');
    };
    room.on(RoomEvent.Disconnected, handleDisconnected);
    return () => {
      room.off(RoomEvent.Disconnected, handleDisconnected);
    };
  }, [room]);

  return (
    <AnimatePresence mode="wait">
      {!isConnected && (
        <MotionWelcomeView
          key="welcome"
          {...VIEW_MOTION_PROPS}
          startButtonText="Start call"
          onStartCall={handleStartCall}
        />
      )}
      {isConnected && (
        <MotionSessionView
          key="session-view"
          {...VIEW_MOTION_PROPS}
          preConnectMessage={
            agent.isConnected || agent.canListen
              ? 'Agent is listening, ask it a question'
              : 'Waiting for agent'
          }
          controls={{
            leave: true,
            microphone: true,
            chat: true,
            camera: isVideoInputSupported,
            screenShare: isVideoInputSupported,
          }}
          isPreConnectBufferEnabled={false}
          themeMode={resolvedTheme === 'dark' ? 'dark' : 'light'}
          className="fixed inset-0"
        />
      )}
    </AnimatePresence>
  );
}
