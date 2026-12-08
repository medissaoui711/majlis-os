import { useEffect, useState } from 'react';
import type { RealtimeEvent } from '../context/AppContext';

export function useRealtimeEvents() {
  const [events, setEvents] = useState<RealtimeEvent[]>([]);
  useEffect(() => {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${location.host}/api/events`);
    socket.onmessage = (message) => {
      try {
        const event = JSON.parse(String(message.data)) as RealtimeEvent;
        setEvents((previous) => [event, ...previous].slice(0, 25));
      } catch { /* Ignore malformed broadcasts; the socket remains available. */ }
    };
    return () => socket.close();
  }, []);
  return events;
}
