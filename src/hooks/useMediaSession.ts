import { useEffect } from 'react';

interface MediaSessionConfig {
  title: string;
  artist?: string;
  album?: string;
  artwork?: string;
  onPlay?: () => void;
  onPause?: () => void;
  onSeekBackward?: () => void;
  onSeekForward?: () => void;
  onPreviousTrack?: () => void;
  onNextTrack?: () => void;
  onSeekTo?: (time: number) => void;
}

/**
 * Hook to integrate with the Media Session API for lock screen controls
 */
export function useMediaSession(config: MediaSessionConfig | null) {
  const active = config !== null;
  const { title, artist, album, artwork, onPlay, onPause, onSeekBackward, onSeekForward,
    onPreviousTrack, onNextTrack, onSeekTo } = config ?? {};

  useEffect(() => {
    if (!active || !('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    return () => {
      session.metadata = null;
      session.playbackState = 'none';
      setMediaSessionPosition(session);
    };
  }, [active]);

  useEffect(() => {
    if (!active || !('mediaSession' in navigator)) return;

    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist: artist || 'Narratoqo',
      album: album || 'Text to Speech',
      artwork: artwork
        ? [
            { src: artwork, sizes: '96x96', type: 'image/png' },
            { src: artwork, sizes: '128x128', type: 'image/png' },
            { src: artwork, sizes: '192x192', type: 'image/png' },
            { src: artwork, sizes: '256x256', type: 'image/png' },
            { src: artwork, sizes: '384x384', type: 'image/png' },
            { src: artwork, sizes: '512x512', type: 'image/png' },
          ]
        : [],
    });
  }, [active, title, artist, album, artwork]);

  useEffect(() => {
    if (!active || !('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    let retired = false;

    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler | undefined]> = [
      ['play', onPlay],
      ['pause', onPause],
      ['seekbackward', onSeekBackward],
      ['seekforward', onSeekForward],
      ['previoustrack', onPreviousTrack],
      ['nexttrack', onNextTrack],
      ['seekto', onSeekTo && (({ seekTime }) => {
        if (seekTime !== undefined) onSeekTo(seekTime);
      })],
    ];

    const registered: MediaSessionAction[] = [];
    for (const [action, handler] of handlers) {
      if (!handler) continue;
      try {
        session.setActionHandler(action, (details) => {
          if (!retired) handler(details);
        });
        registered.push(action);
      } catch (e) {
        console.warn(`Media Session action '${action}' not supported`, e);
      }
    }

    return () => {
      retired = true;
      for (const action of registered) {
        try {
          session.setActionHandler(action, null);
        } catch (e) {
          console.warn(`Could not clear Media Session action '${action}'`, e);
        }
      }
    };
  }, [active, onPlay, onPause, onSeekBackward, onSeekForward, onPreviousTrack, onNextTrack, onSeekTo]);
}

/**
 * Update playback state in Media Session
 */
export function updateMediaSessionState(state: 'playing' | 'paused' | 'none') {
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = state;
  }
}

/**
 * Update playback position in Media Session
 */
export function updateMediaSessionPosition(
  duration: number,
  position: number,
  playbackRate: number = 1
) {
  if (!('mediaSession' in navigator)) return;
  if (duration <= 0) setMediaSessionPosition(navigator.mediaSession);
  else setMediaSessionPosition(navigator.mediaSession, {
    duration,
    position: Math.min(position, duration),
    playbackRate,
  });
}

function setMediaSessionPosition(session: MediaSession, state?: MediaPositionState) {
  try {
    session.setPositionState(state);
  } catch {
    // Position reporting is optional. Keep playback and action cleanup working.
  }
}
