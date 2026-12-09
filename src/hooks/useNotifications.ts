import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  clearRecentNotifications,
  getMutedFans,
  getNotificationsMuted,
  getRecentNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  setNotificationsMuted,
  toggleMuteFan as invokeToggleMuteFan,
  type NotificationRecord,
} from "../api";

export type NotificationEventType = "message" | "tip" | "purchase";

export type IncomingCfNotification = {
  modelId: string;
  modelName: string;
  modelUsername: string;
  modelAvatar: string | null;
  fanId: string;
  fanName: string;
  msgId: string;
  eventType: NotificationEventType;
  text: string;
  amount: number | null;
  createdAtUnix: number;
  source: "ws" | "poll";
};

export type NotificationItem = NotificationRecord;

const MAX_NOTIFICATIONS = 100;
const SOUND_STORAGE_KEY = "cf-notif-sound";

function normalizeFanKey(fanId: string): string {
  const trimmed = fanId.trim();
  if (/^u\d+$/i.test(trimmed)) {
    return trimmed.slice(1);
  }
  return trimmed;
}

function readInitialSoundEnabled(): boolean {
  try {
    const stored = localStorage.getItem(SOUND_STORAGE_KEY);
    if (stored === "0" || stored === "false") return false;
    return true;
  } catch {
    return true;
  }
}

function sanitizeRecord(raw: NotificationRecord): NotificationItem {
  return {
    id: String(raw.id || ""),
    modelId: String(raw.modelId || "").trim(),
    modelName:
      raw.modelName?.trim() ||
      (raw.modelUsername?.trim() ? `@${raw.modelUsername.trim()}` : "Modelo"),
    modelUsername: raw.modelUsername?.trim() || "",
    modelAvatar: raw.modelAvatar ?? null,
    fanId: normalizeFanKey(String(raw.fanId || "")),
    fanName: raw.fanName?.trim() || "Fan",
    msgId: String(raw.msgId || "").trim(),
    eventType:
      raw.eventType === "tip" || raw.eventType === "purchase" ? raw.eventType : "message",
    text: raw.text?.trim() || "",
    amount: typeof raw.amount === "number" && Number.isFinite(raw.amount) ? raw.amount : null,
    timestamp:
      typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp) && raw.timestamp > 0
        ? raw.timestamp
        : Date.now(),
    read: Boolean(raw.read),
    source: raw.source === "ws" ? "ws" : "poll",
  };
}

let sharedAudioCtx: AudioContext | null = null;

function playNotificationChime(eventType: NotificationEventType): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === "suspended") {
      void sharedAudioCtx.resume().catch(() => undefined);
    }
    const now = sharedAudioCtx.currentTime;
    const isRevenue = eventType === "tip" || eventType === "purchase";
    const notes = isRevenue ? [659.25, 880] : [587.33];

    notes.forEach((freq, idx) => {
      if (!sharedAudioCtx) return;
      const osc = sharedAudioCtx.createOscillator();
      const gain = sharedAudioCtx.createGain();
      const start = now + idx * 0.085;
      const duration = isRevenue ? 0.17 : 0.14;

      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.065, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);

      osc.connect(gain);
      gain.connect(sharedAudioCtx.destination);

      osc.start(start);
      osc.stop(start + duration + 0.02);
    });
  } catch {
    // Ignore Web Audio restrictions when window hasn't had user interaction yet.
  }
}

export function useNotifications(
  modelIds: string[] = [],
  options?: { playSound?: boolean },
) {
  const playSound = options?.playSound ?? !window.__CF_VIEW__;
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(readInitialSoundEnabled);
  const [alertsMuted, setAlertsMuted] = useState(false);
  const [mutedFansByModel, setMutedFansByModel] = useState<Record<string, string[]>>({});
  const soundEnabledRef = useRef(soundEnabled);
  const alertsMutedRef = useRef(alertsMuted);
  const playSoundRef = useRef(playSound);

  playSoundRef.current = playSound;

  useEffect(() => {
    alertsMutedRef.current = alertsMuted;
  }, [alertsMuted]);

  useEffect(() => {
    let alive = true;
    void getNotificationsMuted()
      .then((muted) => {
        if (alive) setAlertsMuted(Boolean(muted));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let stop: (() => void) | null = null;
    void listen<boolean>("cf-notifications-muted", (event) => {
      if (!alive) return;
      setAlertsMuted(Boolean(event.payload));
    })
      .then((unlisten) => {
        if (alive) stop = unlisten;
        else unlisten();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (stop) stop();
    };
  }, []);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
    try {
      localStorage.setItem(SOUND_STORAGE_KEY, soundEnabled ? "1" : "0");
    } catch {
      // Ignore storage quota / privacy errors.
    }
  }, [soundEnabled]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SOUND_STORAGE_KEY || event.newValue == null) return;
      const next = event.newValue !== "0" && event.newValue !== "false";
      setSoundEnabled((current) => (current === next ? current : next));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const refreshMutedFans = useCallback(async (ids: string[]) => {
    const unique = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return;

    const results = await Promise.allSettled(
      unique.map(async (modelId) => {
        const fans = await getMutedFans(modelId);
        return [modelId, fans.map(normalizeFanKey)] as const;
      }),
    );

    setMutedFansByModel((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const res of results) {
        if (res.status !== "fulfilled") continue;
        const [modelId, fans] = res.value;
        const prevList = prev[modelId] ?? [];
        if (prevList.length !== fans.length || prevList.some((v, idx) => v !== fans[idx])) {
          next[modelId] = fans;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const modelIdsKey = useMemo(
    () => Array.from(new Set(modelIds.filter(Boolean))).sort().join(","),
    [modelIds],
  );

  useEffect(() => {
    if (!modelIdsKey) return;
    void refreshMutedFans(modelIdsKey.split(","));
  }, [modelIdsKey, refreshMutedFans]);

  useEffect(() => {
    let alive = true;
    const stops: Array<() => void> = [];

    void getRecentNotifications()
      .then((records) => {
        if (!alive || !Array.isArray(records)) return;
        setNotifications(records.map(sanitizeRecord).slice(0, MAX_NOTIFICATIONS));
      })
      .catch(() => undefined);

    void listen<IncomingCfNotification>("cf-notification", (event) => {
      if (!alive || !event.payload) return;
      const payload = event.payload;
      const modelId = String(payload.modelId || "").trim();
      const msgId = String(payload.msgId || "").trim();
      if (!modelId || !msgId) return;

      const eventType: NotificationEventType =
        payload.eventType === "tip" || payload.eventType === "purchase"
          ? payload.eventType
          : "message";

      const id = `${modelId}:${eventType}:${msgId}`;
      const tsSeconds = Number(payload.createdAtUnix);
      const timestamp =
        Number.isFinite(tsSeconds) && tsSeconds > 0 ? tsSeconds * 1000 : Date.now();

      const item = sanitizeRecord({
        id,
        modelId,
        modelName: payload.modelName,
        modelUsername: payload.modelUsername,
        modelAvatar: payload.modelAvatar ?? null,
        fanId: payload.fanId,
        fanName: payload.fanName,
        msgId,
        eventType,
        text: payload.text,
        amount: payload.amount,
        timestamp,
        read: false,
        source: payload.source === "ws" ? "ws" : "poll",
      });

      let inserted = false;
      setNotifications((prev) => {
        if (prev.some((existing) => existing.id === item.id)) {
          return prev;
        }
        inserted = true;
        return [item, ...prev].slice(0, MAX_NOTIFICATIONS);
      });

      if (
        inserted &&
        playSoundRef.current &&
        soundEnabledRef.current &&
        !alertsMutedRef.current
      ) {
        playNotificationChime(item.eventType);
      }
    })
      .then((unlisten) => {
        if (alive) stops.push(unlisten);
        else unlisten();
      })
      .catch(() => undefined);

    void listen<NotificationRecord[]>("cf-notifications-updated", (event) => {
      if (!alive || !Array.isArray(event.payload)) return;
      setNotifications(event.payload.map(sanitizeRecord).slice(0, MAX_NOTIFICATIONS));
    })
      .then((unlisten) => {
        if (alive) stops.push(unlisten);
        else unlisten();
      })
      .catch(() => undefined);

    return () => {
      alive = false;
      stops.forEach((stop) => stop());
    };
  }, []);

  const unreadCount = useMemo(
    () => notifications.reduce((acc, item) => acc + (item.read ? 0 : 1), 0),
    [notifications],
  );

  const unreadByModel = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of notifications) {
      if (!item.read) {
        map.set(item.modelId, (map.get(item.modelId) ?? 0) + 1);
      }
    }
    return map;
  }, [notifications]);

  const markAsRead = useCallback((id: string) => {
    setNotifications((prev) =>
      prev.map((item) => (item.id === id && !item.read ? { ...item, read: true } : item)),
    );
    void markNotificationRead(id).catch(() => undefined);
  }, []);

  const markAllAsRead = useCallback(() => {
    setNotifications((prev) =>
      prev.some((item) => !item.read)
        ? prev.map((item) => (item.read ? item : { ...item, read: true }))
        : prev,
    );
    void markAllNotificationsRead().catch(() => undefined);
  }, []);

  const clearNotifications = useCallback(() => {
    setNotifications([]);
    void clearRecentNotifications().catch(() => undefined);
  }, []);

  const toggleSound = useCallback(() => {
    setSoundEnabled((prev) => !prev);
  }, []);

  const toggleAlertsMuted = useCallback(async () => {
    const next = !alertsMutedRef.current;
    const stored = await setNotificationsMuted(next);
    setAlertsMuted(Boolean(stored));
    return Boolean(stored);
  }, []);

  const isFanMuted = useCallback(
    (modelId: string, fanId: string): boolean => {
      const normalized = normalizeFanKey(fanId);
      if (!modelId || !normalized) return false;
      const list = mutedFansByModel[modelId];
      return Boolean(list && list.includes(normalized));
    },
    [mutedFansByModel],
  );

  const toggleMuteFan = useCallback(async (modelId: string, fanId: string): Promise<boolean> => {
    const normalized = normalizeFanKey(fanId);
    if (!modelId || !normalized) return false;
    const nowMuted = await invokeToggleMuteFan(modelId, normalized);
    setMutedFansByModel((prev) => {
      const current = prev[modelId] ?? [];
      const set = new Set(current);
      if (nowMuted) {
        set.add(normalized);
      } else {
        set.delete(normalized);
      }
      return {
        ...prev,
        [modelId]: Array.from(set).sort(),
      };
    });
    return nowMuted;
  }, []);

  return {
    notifications,
    unreadCount,
    unreadByModel,
    soundEnabled,
    alertsMuted,
    mutedFansByModel,
    toggleSound,
    toggleAlertsMuted,
    markAsRead,
    markAllAsRead,
    clearNotifications,
    isFanMuted,
    toggleMuteFan,
    refreshMutedFans,
  };
}
