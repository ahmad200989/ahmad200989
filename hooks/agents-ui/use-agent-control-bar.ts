import { useCallback } from 'react';
import { Track } from 'livekit-client';
import {
  type TrackReference,
  useLocalParticipantPermissions,
  usePersistentUserChoices,
  useRoomContext,
  useSessionContext,
  useTrackToggle,
} from '@livekit/components-react';
import { runMicOperation, setMicrophoneMutedByUser } from '@/lib/agents-ui/mic-health';

const trackSourceToProtocol = (source: Track.Source) => {
  // NOTE: this mapping avoids importing the protocol package as that leads to a significant bundle size increase
  switch (source) {
    case Track.Source.Camera:
      return 1;
    case Track.Source.Microphone:
      return 2;
    case Track.Source.ScreenShare:
      return 3;
    default:
      return 0;
  }
};

export interface PublishPermissions {
  camera: boolean;
  microphone: boolean;
  screenShare: boolean;
  data: boolean;
}

export function usePublishPermissions(): PublishPermissions {
  const localPermissions = useLocalParticipantPermissions();

  const canPublishSource = (source: Track.Source) => {
    return (
      !!localPermissions?.canPublish &&
      (localPermissions.canPublishSources.length === 0 ||
        localPermissions.canPublishSources.includes(trackSourceToProtocol(source)))
    );
  };

  return {
    camera: canPublishSource(Track.Source.Camera),
    microphone: canPublishSource(Track.Source.Microphone),
    screenShare: canPublishSource(Track.Source.ScreenShare),
    data: localPermissions?.canPublishData ?? false,
  };
}

export interface UseInputControlsProps {
  saveUserChoices?: boolean;
  onDisconnect?: () => void;
  onDeviceError?: (error: { source: Track.Source; error: Error }) => void;
}

export interface UseInputControlsReturn {
  microphoneTrack?: TrackReference;
  microphoneToggle: ReturnType<typeof useTrackToggle<Track.Source.Microphone>>;
  cameraToggle: ReturnType<typeof useTrackToggle<Track.Source.Camera>>;
  screenShareToggle: ReturnType<typeof useTrackToggle<Track.Source.ScreenShare>>;
  handleAudioDeviceChange: (deviceId: string) => void;
  handleVideoDeviceChange: (deviceId: string) => void;
  handleMicrophoneDeviceSelectError: (error: Error) => void;
  handleCameraDeviceSelectError: (error: Error) => void;
}

export function useInputControls({
  saveUserChoices = true,
  onDeviceError,
}: UseInputControlsProps = {}): UseInputControlsReturn {
  const {
    local: { microphoneTrack },
  } = useSessionContext();
  const room = useRoomContext();

  const handleMicrophoneToggleError = useCallback(
    (error: Error) => onDeviceError?.({ source: Track.Source.Microphone, error }),
    [onDeviceError]
  );
  const handleCameraToggleError = useCallback(
    (error: Error) => onDeviceError?.({ source: Track.Source.Camera, error }),
    [onDeviceError]
  );
  const handleScreenShareToggleError = useCallback(
    (error: Error) => onDeviceError?.({ source: Track.Source.ScreenShare, error }),
    [onDeviceError]
  );

  const microphoneToggle = useTrackToggle({
    source: Track.Source.Microphone,
    onDeviceError: handleMicrophoneToggleError,
  });

  const cameraToggle = useTrackToggle({
    source: Track.Source.Camera,
    onDeviceError: handleCameraToggleError,
  });

  const screenShareToggle = useTrackToggle({
    source: Track.Source.ScreenShare,
    onDeviceError: handleScreenShareToggleError,
  });

  const {
    saveAudioInputEnabled,
    saveVideoInputEnabled,
    saveAudioInputDeviceId,
    saveVideoInputDeviceId,
  } = usePersistentUserChoices({ preventSave: !saveUserChoices });

  const handleAudioDeviceChange = useCallback(
    (deviceId: string) => {
      saveAudioInputDeviceId(deviceId ?? 'default');
    },
    [saveAudioInputDeviceId]
  );

  const handleVideoDeviceChange = useCallback(
    (deviceId: string) => {
      saveVideoInputDeviceId(deviceId ?? 'default');
    },
    [saveVideoInputDeviceId]
  );

  const handleToggleCamera = useCallback(
    async (enabled?: boolean) => {
      if (screenShareToggle.enabled) {
        screenShareToggle.toggle(false);
      }
      await cameraToggle.toggle(enabled);
      // persist video input enabled preference
      saveVideoInputEnabled(!cameraToggle.enabled);
    },
    [cameraToggle, screenShareToggle, saveVideoInputEnabled]
  );

  const handleToggleMicrophone = useCallback(
    // Ignore the button's boolean: it comes from a UI observable that can lag the room. A stale
    // value would turn an "unmute" click into a mute. The room is the source of truth.
    async () =>
      runMicOperation(async () => {
        const nextEnabled = !room.localParticipant.isMicrophoneEnabled;
        setMicrophoneMutedByUser(!nextEnabled);

        let actuallyEnabled = false;
        try {
          if (nextEnabled) {
            // A muted track can outlive a broken input device. Unpublish it so toggling back on
            // acquires a fresh MediaStreamTrack instead of unmuting a dead one.
            const publication = room.localParticipant.getTrackPublication(Track.Source.Microphone);
            const localTrack = publication?.track;
            const mediaTrack = localTrack?.mediaStreamTrack;
            if (localTrack && (!mediaTrack || mediaTrack.readyState === 'ended')) {
              await room.localParticipant.unpublishTrack(localTrack, true).catch(() => {});
            }

            await microphoneToggle.toggle(true);
            if (!room.localParticipant.isMicrophoneEnabled) {
              await microphoneToggle.toggle(false);
              await microphoneToggle.toggle(true);
            }
          } else {
            await microphoneToggle.toggle(false);
          }
        } finally {
          // Keep the recovery heartbeat and the saved preference aligned with the real track,
          // even if the browser denied the device switch.
          actuallyEnabled = room.localParticipant.isMicrophoneEnabled;
          setMicrophoneMutedByUser(!actuallyEnabled);
          saveAudioInputEnabled(actuallyEnabled);
        }
        return actuallyEnabled;
      }),
    [microphoneToggle, room, saveAudioInputEnabled]
  );

  const handleToggleScreenShare = useCallback(
    async (enabled?: boolean) => {
      if (cameraToggle.enabled) {
        cameraToggle.toggle(false);
      }
      await screenShareToggle.toggle(enabled);
    },
    [cameraToggle, screenShareToggle]
  );
  const handleMicrophoneDeviceSelectError = useCallback(
    (error: Error) => onDeviceError?.({ source: Track.Source.Microphone, error }),
    [onDeviceError]
  );

  const handleCameraDeviceSelectError = useCallback(
    (error: Error) => onDeviceError?.({ source: Track.Source.Camera, error }),
    [onDeviceError]
  );

  return {
    microphoneTrack,
    cameraToggle: {
      ...cameraToggle,
      toggle: handleToggleCamera,
    },
    microphoneToggle: {
      ...microphoneToggle,
      toggle: handleToggleMicrophone,
    },
    screenShareToggle: {
      ...screenShareToggle,
      toggle: handleToggleScreenShare,
    },
    handleAudioDeviceChange,
    handleVideoDeviceChange,
    handleMicrophoneDeviceSelectError,
    handleCameraDeviceSelectError,
  };
}
