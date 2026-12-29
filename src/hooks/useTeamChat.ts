import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage } from "../api";
import { SHIFT_CHANGED_EVENT } from "../reports/useReportTimeZone";
import {
  GENERAL_PEER_KEY,
  applyIncomingMessageToOverview,
  getPeerLastReadId,
  invalidateTeamChatOverview,
  isTeamChatSoundEnabled,
  loadTeamChatMessages,
  loadTeamChatOverview,
  markPeerReadInOverview,
  markTeamChatRead,
  mergeTeamMessages,
  peerKeyForMessage,
  playTeamChatChime,
  sendTeamMessage as sendTeamMessageApi,
  setTeamChatSoundEnabled,
  subscribeTeamChat,
  totalUnreadTeamChat,
  type TeamChatMessage,
  type TeamChatOverview,
} from "../teamChat";

export type TeamChatThreadState = {
  messages: TeamChatMessage[];
  hasMore: boolean;
  loaded: boolean;
  loading: boolean;
  loadingOlder: boolean;
  error: string | null;
};

const EMPTY_THREAD: TeamChatThreadState = {
  messages: [],
  hasMore: false,
  loaded: false,
  loading: false,
  loadingOlder: false,
  error: null,
};

const OVERVIEW_STALE_MS = 2 * 60_000;
const MARK_READ_DEBOUNCE_MS = 800;

export function useTeamChat(userId: string, isOpen: boolean) {
  const [overview, setOverview] = useState<TeamChatOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewRefreshing, setOverviewRefreshing] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [activePeerKey, setActivePeerKey] = useState<string>(GENERAL_PEER_KEY);
  const [threads, setThreads] = useState<Record<string, TeamChatThreadState>>({});
  const [sending, setSending] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(isTeamChatSoundEnabled);
  const [connectionStatus, setConnectionStatus] = useState<string>("CONNECTING");

  const isOpenRef = useRef(isOpen);
  const activePeerRef = useRef(activePeerKey);
  const isAtBottomRef = useRef(true);
  const soundEnabledRef = useRef(soundEnabled);
  const overviewRef = useRef<TeamChatOverview | null>(overview);
  const threadsRef = useRef<Record<string, TeamChatThreadState>>(threads);
  const lastOverviewAtRef = useRef(0);
  const seenMessageIdsRef = useRef<Set<number>>(new Set());
  const pendingMarkReadRef = useRef<Map<string, { timer: number; lastId: number }>>(new Map());
  const persistedReadIdRef = useRef<Map<string, number>>(new Map());
  const hadInitialSubscribeRef = useRef(false);
  const needsCatchupRef = useRef(false);
  const aliveRef = useRef(true);
  const unknownSenderTimerRef = useRef<number | null>(null);

  isOpenRef.current = isOpen;
  activePeerRef.current = activePeerKey;
  soundEnabledRef.current = soundEnabled;
  overviewRef.current = overview;
  threadsRef.current = threads;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      for (const pending of pendingMarkReadRef.current.values()) {
        window.clearTimeout(pending.timer);
      }
      pendingMarkReadRef.current.clear();
      if (unknownSenderTimerRef.current !== null) {
        window.clearTimeout(unknownSenderTimerRef.current);
        unknownSenderTimerRef.current = null;
      }
    };
  }, []);

  const flushMarkRead = useCallback((peerKey: string) => {
    const entry = pendingMarkReadRef.current.get(peerKey);
    if (!entry) return;
    window.clearTimeout(entry.timer);
    pendingMarkReadRef.current.delete(peerKey);

    const prevPersisted = persistedReadIdRef.current.get(peerKey) ?? 0;
    if (entry.lastId <= prevPersisted) return;
    persistedReadIdRef.current.set(peerKey, entry.lastId);

    void markTeamChatRead(peerKey, entry.lastId).catch(() => {
      // Allow retry on the next read signal if network request failed.
      if ((persistedReadIdRef.current.get(peerKey) ?? 0) === entry.lastId) {
        persistedReadIdRef.current.set(peerKey, prevPersisted);
      }
    });
  }, []);

  const scheduleMarkRead = useCallback(
    (peerKey: string, candidateId: number) => {
      if (!Number.isSafeInteger(candidateId) || candidateId <= 0) return;

      const currentOverviewRead = getPeerLastReadId(overviewRef.current, peerKey);
      const alreadyPersisted = persistedReadIdRef.current.get(peerKey) ?? 0;
      const pending = pendingMarkReadRef.current.get(peerKey);
      const highestKnown = Math.max(currentOverviewRead, alreadyPersisted, pending?.lastId ?? 0);

      setOverview((prev) => (prev ? markPeerReadInOverview(prev, peerKey, candidateId) : prev));

      if (candidateId <= highestKnown) return;

      if (pending) {
        window.clearTimeout(pending.timer);
      }
      const timer = window.setTimeout(() => {
        flushMarkRead(peerKey);
      }, MARK_READ_DEBOUNCE_MS);
      pendingMarkReadRef.current.set(peerKey, { timer, lastId: candidateId });
    },
    [flushMarkRead],
  );

  const refreshOverview = useCallback(async (force = false) => {
    if (force) {
      invalidateTeamChatOverview();
      if (aliveRef.current) setOverviewRefreshing(true);
    }
    try {
      const data = await loadTeamChatOverview(force);
      if (!aliveRef.current) return;
      lastOverviewAtRef.current = Date.now();
      persistedReadIdRef.current.set(
        GENERAL_PEER_KEY,
        Math.max(persistedReadIdRef.current.get(GENERAL_PEER_KEY) ?? 0, data.general.last_read_id),
      );
      for (const dm of data.dms) {
        persistedReadIdRef.current.set(
          dm.peer_id,
          Math.max(persistedReadIdRef.current.get(dm.peer_id) ?? 0, dm.last_read_id),
        );
      }
      setOverview(data);
      setOverviewError(null);
    } catch (caught) {
      if (!aliveRef.current) return;
      setOverviewError(errorMessage(caught));
    } finally {
      if (aliveRef.current) {
        setOverviewLoading(false);
        setOverviewRefreshing(false);
      }
    }
  }, []);

  const loadThread = useCallback(
    async (peerKey: string, force = false) => {
      const existing = threadsRef.current[peerKey];
      if (!force && (existing?.loaded || existing?.loading)) return;

      setThreads((prev) => ({
        ...prev,
        [peerKey]: {
          ...(prev[peerKey] ?? EMPTY_THREAD),
          loading: true,
          error: null,
        },
      }));

      try {
        const result = await loadTeamChatMessages(peerKey, userId);
        if (!aliveRef.current) return;
        for (const msg of result.messages) {
          seenMessageIdsRef.current.add(msg.id);
        }

        let maxLoadedId = 0;
        setThreads((prev) => {
          const current = prev[peerKey] ?? EMPTY_THREAD;
          const merged = mergeTeamMessages(current.messages, result.messages);
          if (merged.length > 0) {
            maxLoadedId = merged[merged.length - 1].id;
          }
          return {
            ...prev,
            [peerKey]: {
              messages: merged,
              hasMore: result.hasMore,
              loaded: true,
              loading: false,
              loadingOlder: false,
              error: null,
            },
          };
        });

        const overviewLastId =
          peerKey === GENERAL_PEER_KEY
            ? overviewRef.current?.general.last_id ?? 0
            : overviewRef.current?.dms.find((dm) => dm.peer_id === peerKey)?.last_id ?? 0;
        const targetReadId = Math.max(maxLoadedId, overviewLastId);
        if (targetReadId > 0 && isOpenRef.current && activePeerRef.current === peerKey) {
          scheduleMarkRead(peerKey, targetReadId);
        }
      } catch (caught) {
        if (!aliveRef.current) return;
        setThreads((prev) => ({
          ...prev,
          [peerKey]: {
            ...(prev[peerKey] ?? EMPTY_THREAD),
            loading: false,
            error: errorMessage(caught),
          },
        }));
      }
    },
    [scheduleMarkRead, userId],
  );

  const catchUpActiveThread = useCallback(async () => {
    const peerKey = activePeerRef.current;
    const thread = threadsRef.current[peerKey];
    if (!thread?.loaded) return;
    const lastId = thread.messages.length > 0 ? thread.messages[thread.messages.length - 1].id : 0;
    if (lastId <= 0) {
      await loadThread(peerKey, true);
      return;
    }

    try {
      const result = await loadTeamChatMessages(peerKey, userId, { afterId: lastId, limit: 100 });
      if (!aliveRef.current || result.messages.length === 0) return;
      for (const msg of result.messages) {
        seenMessageIdsRef.current.add(msg.id);
      }
      setThreads((prev) => {
        const current = prev[peerKey] ?? EMPTY_THREAD;
        return {
          ...prev,
          [peerKey]: {
            ...current,
            messages: mergeTeamMessages(current.messages, result.messages),
          },
        };
      });
      const newestId = result.messages[result.messages.length - 1].id;
      if (isOpenRef.current && document.visibilityState === "visible" && isAtBottomRef.current) {
        scheduleMarkRead(peerKey, newestId);
      }
    } catch {
      // Non-fatal catch-up failure; overview refresh keeps badges synced.
    }
  }, [loadThread, scheduleMarkRead, userId]);

  const loadOlder = useCallback(
    async (peerKey: string) => {
      const thread = threadsRef.current[peerKey];
      if (!thread || !thread.loaded || !thread.hasMore || thread.loadingOlder || thread.messages.length === 0) {
        return;
      }
      const oldestId = thread.messages[0].id;
      setThreads((prev) => ({
        ...prev,
        [peerKey]: {
          ...(prev[peerKey] ?? EMPTY_THREAD),
          loadingOlder: true,
          error: null,
        },
      }));
      try {
        const result = await loadTeamChatMessages(peerKey, userId, { beforeId: oldestId });
        if (!aliveRef.current) return;
        for (const msg of result.messages) {
          seenMessageIdsRef.current.add(msg.id);
        }
        setThreads((prev) => {
          const current = prev[peerKey] ?? EMPTY_THREAD;
          return {
            ...prev,
            [peerKey]: {
              ...current,
              messages: mergeTeamMessages(result.messages, current.messages),
              hasMore: result.hasMore,
              loadingOlder: false,
            },
          };
        });
      } catch (caught) {
        if (!aliveRef.current) return;
        setThreads((prev) => ({
          ...prev,
          [peerKey]: {
            ...(prev[peerKey] ?? EMPTY_THREAD),
            loadingOlder: false,
            error: errorMessage(caught),
          },
        }));
      }
    },
    [userId],
  );

  // Initial lightweight overview fetch (zero message history downloaded at startup).
  useEffect(() => {
    seenMessageIdsRef.current.clear();
    persistedReadIdRef.current.clear();
    hadInitialSubscribeRef.current = false;
    needsCatchupRef.current = false;
    void refreshOverview(false);
  }, [refreshOverview, userId]);

  // Single Realtime channel mounted exclusively in AppShell (never in child WebViews).
  useEffect(() => {
    const handleIncoming = (msg: TeamChatMessage) => {
      if (!aliveRef.current) return;
      const peerKey = peerKeyForMessage(msg, userId);
      if (!peerKey) return;
      if (seenMessageIdsRef.current.has(msg.id)) return;
      seenMessageIdsRef.current.add(msg.id);

      const isMine = msg.sender_id === userId;
      const windowVisible = typeof document !== "undefined" && document.visibilityState === "visible";
      const readingLive =
        isOpenRef.current &&
        activePeerRef.current === peerKey &&
        windowVisible &&
        isAtBottomRef.current;

      setThreads((prev) => {
        const current = prev[peerKey];
        if (!current?.loaded) return prev;
        return {
          ...prev,
          [peerKey]: {
            ...current,
            messages: mergeTeamMessages(current.messages, [msg]),
          },
        };
      });

      setOverview((prev) => {
        if (!prev) return prev;
        return applyIncomingMessageToOverview(prev, msg, userId, {
          markAsRead: isMine || readingLive,
        });
      });

      if (!isMine && readingLive) {
        scheduleMarkRead(peerKey, msg.id);
      } else if (!isMine && soundEnabledRef.current) {
        playTeamChatChime();
      }

      // If a brand-new employee sent a message, refresh member directory once lazily.
      const knownMembers = overviewRef.current?.members ?? [];
      if (knownMembers.length > 0 && !knownMembers.some((member) => member.id === msg.sender_id)) {
        if (unknownSenderTimerRef.current !== null) {
          window.clearTimeout(unknownSenderTimerRef.current);
        }
        unknownSenderTimerRef.current = window.setTimeout(() => {
          unknownSenderTimerRef.current = null;
          void refreshOverview(true);
        }, 600);
      }
    };

    const stop = subscribeTeamChat(userId, handleIncoming, (status) => {
      if (!aliveRef.current) return;
      setConnectionStatus(status);
      if (status === "SUBSCRIBED") {
        if (!hadInitialSubscribeRef.current) {
          hadInitialSubscribeRef.current = true;
          return;
        }
        if (needsCatchupRef.current) {
          needsCatchupRef.current = false;
          void refreshOverview(true);
          void catchUpActiveThread();
        }
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        if (hadInitialSubscribeRef.current) {
          needsCatchupRef.current = true;
        }
      }
    });

    const onOnline = () => {
      needsCatchupRef.current = true;
      void refreshOverview(true);
      void catchUpActiveThread();
    };
    window.addEventListener("online", onOnline);

    return () => {
      stop();
      window.removeEventListener("online", onOnline);
    };
  }, [catchUpActiveThread, refreshOverview, scheduleMarkRead, userId]);

  // Refresh overview (for in-shift dots) on local shift check-in/check-out only (zero polling).
  useEffect(() => {
    let timer: number | undefined;
    const onShiftChanged = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void refreshOverview(true);
      }, 1_500);
    };
    window.addEventListener(SHIFT_CHANGED_EVENT, onShiftChanged);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener(SHIFT_CHANGED_EVENT, onShiftChanged);
    };
  }, [refreshOverview]);

  // Lazy load active thread when user opens Chat Interno or switches conversation.
  useEffect(() => {
    if (!isOpen) return;
    if (Date.now() - lastOverviewAtRef.current > OVERVIEW_STALE_MS) {
      void refreshOverview(true);
    }
    const thread = threadsRef.current[activePeerKey];
    if (!thread?.loaded && !thread?.loading) {
      void loadThread(activePeerKey);
    } else if (thread?.loaded) {
      const lastLoadedId = thread.messages.length > 0 ? thread.messages[thread.messages.length - 1].id : 0;
      const overviewLastId =
        activePeerKey === GENERAL_PEER_KEY
          ? overviewRef.current?.general.last_id ?? 0
          : overviewRef.current?.dms.find((dm) => dm.peer_id === activePeerKey)?.last_id ?? 0;
      const targetId = Math.max(lastLoadedId, overviewLastId);
      if (targetId > 0) {
        scheduleMarkRead(activePeerKey, targetId);
      }
    }
  }, [activePeerKey, isOpen, loadThread, refreshOverview, scheduleMarkRead]);

  // Mark active thread read when returning to visible window while scrolled to bottom.
  useEffect(() => {
    if (!isOpen) return;
    const onVisible = () => {
      if (document.visibilityState !== "visible" || !isAtBottomRef.current) return;
      const peerKey = activePeerRef.current;
      const thread = threadsRef.current[peerKey];
      const lastLoadedId = thread?.messages.length ? thread.messages[thread.messages.length - 1].id : 0;
      if (lastLoadedId > 0) {
        scheduleMarkRead(peerKey, lastLoadedId);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [isOpen, scheduleMarkRead]);

  const setAtBottom = useCallback(
    (atBottom: boolean) => {
      isAtBottomRef.current = atBottom;
      if (!atBottom || !isOpenRef.current) return;
      const peerKey = activePeerRef.current;
      const thread = threadsRef.current[peerKey];
      const lastLoadedId = thread?.messages.length ? thread.messages[thread.messages.length - 1].id : 0;
      const overviewLastId =
        peerKey === GENERAL_PEER_KEY
          ? overviewRef.current?.general.last_id ?? 0
          : overviewRef.current?.dms.find((dm) => dm.peer_id === peerKey)?.last_id ?? 0;
      const targetId = Math.max(lastLoadedId, overviewLastId);
      const currentUnread =
        peerKey === GENERAL_PEER_KEY
          ? overviewRef.current?.general.unread_count ?? 0
          : overviewRef.current?.dms.find((dm) => dm.peer_id === peerKey)?.unread_count ?? 0;
      if (targetId > 0 && currentUnread > 0) {
        scheduleMarkRead(peerKey, targetId);
      }
    },
    [scheduleMarkRead],
  );

  const selectPeer = useCallback(
    (peerKey: string) => {
      isAtBottomRef.current = true;
      setActivePeerKey(peerKey);
      const existing = threadsRef.current[peerKey];
      if (existing?.loaded) {
        const lastLoadedId = existing.messages.length > 0 ? existing.messages[existing.messages.length - 1].id : 0;
        const overviewLastId =
          peerKey === GENERAL_PEER_KEY
            ? overviewRef.current?.general.last_id ?? 0
            : overviewRef.current?.dms.find((dm) => dm.peer_id === peerKey)?.last_id ?? 0;
        const targetId = Math.max(lastLoadedId, overviewLastId);
        if (targetId > 0) {
          scheduleMarkRead(peerKey, targetId);
        }
      }
    },
    [scheduleMarkRead],
  );

  const sendMessage = useCallback(
    async (peerKey: string, rawBody: string) => {
      setSending(true);
      try {
        const saved = await sendTeamMessageApi(peerKey, userId, rawBody);
        if (!aliveRef.current) return;
        seenMessageIdsRef.current.add(saved.id);
        setThreads((prev) => {
          const current = prev[peerKey] ?? { ...EMPTY_THREAD, loaded: true };
          return {
            ...prev,
            [peerKey]: {
              ...current,
              loaded: true,
              messages: mergeTeamMessages(current.messages, [saved]),
              error: null,
            },
          };
        });
        setOverview((prev) => {
          if (!prev) return prev;
          return applyIncomingMessageToOverview(prev, saved, userId, { markAsRead: true });
        });
        // Own sent DMs are never counted as unread server-side, so no extra RPC is needed.
        // For #general, we track locally and only persist if another peer sends newer messages.
      } finally {
        if (aliveRef.current) setSending(false);
      }
    },
    [userId],
  );

  const toggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      setTeamChatSoundEnabled(next);
      return next;
    });
  }, []);

  const manualRefresh = useCallback(async () => {
    await Promise.all([
      refreshOverview(true),
      loadThread(activePeerRef.current, true),
    ]);
  }, [loadThread, refreshOverview]);

  const totalUnread = useMemo(() => totalUnreadTeamChat(overview), [overview]);
  const activeThread = threads[activePeerKey] ?? EMPTY_THREAD;

  return {
    overview,
    overviewLoading,
    overviewRefreshing,
    overviewError,
    activePeerKey,
    activeThread,
    totalUnread,
    sending,
    soundEnabled,
    connectionStatus,
    selectPeer,
    loadOlder,
    sendMessage,
    toggleSound,
    manualRefresh,
    setAtBottom,
    retryActiveThread: () => void loadThread(activePeerKey, true),
  };
}
