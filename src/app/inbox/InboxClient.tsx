"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MessageSummary, Label } from "@/lib/gmail";
import { apiFetch, ReconnectRequiredClientError } from "@/lib/api-client";
import {
  getCachedLabels,
  setCachedLabels,
  getCachedMessages,
  setCachedMessages,
  patchCachedMessages,
  messagesCacheKey,
  isFresh,
  MESSAGES_MAX_AGE_MS,
  setReadInAllCachedMessages,
  getKeptRead,
  addKeptRead,
  clearKeptRead,
  setReturnTo,
  getCachedUnreadCount,
  setCachedUnreadCount,
  getCachedLabelUnread,
  setCachedLabelUnread,
} from "@/lib/inbox-cache";
import ComposeModal from "./ComposeModal";
import { onLabelsChanged, onMessageAction, type SyncedAction } from "@/lib/tab-sync";
import { tabTitle, useTabTitle } from "@/lib/use-tab-title";
import LoadingOverlay from "@/components/LoadingOverlay";

type FolderEntry = { key: string; label: string; labelIds?: string[]; color?: string | null };

// Shared with ThreadClient: lets arrow-key next/previous navigation follow
// whichever list (folder/search) the message was opened from.
export const THREAD_ORDER_KEY = "mail:threadOrder";

// Gmail's own sidebar order. "UNREAD" and "ALL" are always shown ("ALL"
// has no labelIds = no filter); everything else only shows once we know it
// actually exists (and isn't hidden) on the connected account.
const SYSTEM_LABEL_ORDER: { id: string; label: string; synthetic?: boolean }[] = [
  { id: "INBOX", label: "Inbox" },
  // Every unread message outside Spam/Trash (which Gmail's list leaves out).
  { id: "UNREAD", label: "Unread", synthetic: true },
  { id: "STARRED", label: "Starred" },
  { id: "IMPORTANT", label: "Important" },
  { id: "SENT", label: "Sent" },
  { id: "DRAFT", label: "Drafts" },
  { id: "ALL", label: "All Mail", synthetic: true },
  { id: "SPAM", label: "Spam" },
  { id: "TRASH", label: "Trash" },
];

// Shown before the real label list has loaded, so the sidebar isn't empty.
const DEFAULT_VISIBLE_IDS = new Set(["INBOX", "STARRED", "SENT", "TRASH"]);

function folderForKey(key: string): FolderEntry {
  const system = SYSTEM_LABEL_ORDER.find((s) => s.id === key);
  if (system) {
    return { key: system.id, label: system.label, labelIds: system.id === "ALL" ? undefined : [system.id] };
  }
  // A user label id (e.g. "Label_12"); its name and colour come from the
  // label list once loaded — the active folder only needs key + labelIds.
  if (/^[\w-]{1,100}$/.test(key)) return { key, label: key, labelIds: [key] };
  return { key: "INBOX", label: "Inbox", labelIds: ["INBOX"] };
}

function inboxPath(folderKey: string, query: string): string {
  const params = new URLSearchParams();
  if (folderKey !== "INBOX") params.set("folder", folderKey);
  if (query) params.set("q", query);
  const qs = params.toString();
  return qs ? `/inbox?${qs}` : "/inbox";
}

// Counted in the Unread folder's badge: unread and not in Spam/Trash.
function countsAsUnread(m: MessageSummary): boolean {
  return m.unread && !m.labelIds.includes("TRASH") && !m.labelIds.includes("SPAM");
}

// Counted in a label's badge — Gmail's own label stat, which counts every
// unread message carrying the label.
function countsAsUnreadIn(m: MessageSummary, labelId: string): boolean {
  return m.unread && m.labelIds.includes(labelId);
}

function fromName(from: string): string {
  const match = from.match(/^"?([^"<]*)"?\s*(<.*>)?$/);
  const name = match?.[1]?.trim();
  return name || from;
}

export default function InboxClient({
  accountEmail,
  initialFolderKey,
  initialQuery,
}: {
  accountEmail: string | null;
  initialFolderKey: string;
  initialQuery: string;
}) {
  const [folder, setFolder] = useState<FolderEntry>(() => folderForKey(initialFolderKey || "INBOX"));
  const [labels, setLabels] = useState<Label[]>([]);
  const [labelsLoaded, setLabelsLoaded] = useState(false);
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const [query, setQuery] = useState(initialQuery);
  const [searchInput, setSearchInput] = useState(initialQuery);
  const [unreadCount, setUnreadCount] = useState<number | null>(null);
  // Unread counts for the pinned labels, keyed by label id.
  const [labelUnread, setLabelUnread] = useState<Record<string, number>>({});
  const [messages, setMessages] = useState<MessageSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [composeOpen, setComposeOpen] = useState(false);
  const [reconnectNeeded, setReconnectNeeded] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [manualRefreshing, setManualRefreshing] = useState(false);

  // Mirrors `messages` for use inside load(), which is a useCallback that
  // doesn't depend on (and so would otherwise close over a stale) messages —
  // needed to merge an infinite-scroll page onto the existing list.
  const messagesRef = useRef<MessageSummary[]>([]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Infinite-scroll pages (inline "Loading more…" text at the bottom) and
  // the silent periodic background refresh stay popup-free on purpose —
  // everything else that sets `loading` gets the popup.
  const [suppressPopup, setSuppressPopup] = useState(false);

  useEffect(() => {
    const cachedLabels = getCachedLabels();
    if (cachedLabels && isFresh(cachedLabels.fetchedAt)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional cache-hit fast path
      setLabels(cachedLabels.labels);
      setLabelsLoaded(true);
    } else {
      apiFetch<{ labels: Label[] }>("/api/gmail/labels")
        .then((data) => {
          setLabels(data.labels);
          setLabelsLoaded(true);
          setCachedLabels(data.labels);
        })
        .catch((err) => {
          if (err instanceof ReconnectRequiredClientError) setReconnectNeeded(true);
          setLabelsLoaded(true);
        });
    }

    apiFetch<{ labelIds: string[] }>("/api/pinned-labels")
      .then((data) => setPinnedIds(data.labelIds))
      .catch(() => {
        // Non-critical — pinning just won't reflect until next load.
      });
  }, []);

  async function togglePin(labelId: string, pinned: boolean) {
    setActionError(null);
    const snapshot = pinnedIds;
    setPinnedIds((prev) => (pinned ? prev.filter((id) => id !== labelId) : [...prev, labelId]));
    try {
      await apiFetch(`/api/pinned-labels/${labelId}`, { method: pinned ? "DELETE" : "PUT" });
    } catch {
      setPinnedIds(snapshot);
      setActionError("Couldn't save that pin — change was undone");
    }
  }

  const systemFolders: FolderEntry[] = SYSTEM_LABEL_ORDER.filter(
    (s) =>
      s.synthetic ||
      (labelsLoaded ? labels.some((l) => l.id === s.id) : DEFAULT_VISIBLE_IDS.has(s.id))
  ).map((s) => folderForKey(s.id));

  const userLabelObjects = labels.filter((l) => l.type === "user");

  // "Inbox | you@example.com", "Clients | …", "Search: invoice | …". A user
  // label's name is only known once the label list has loaded.
  const folderName = SYSTEM_LABEL_ORDER.some((s) => s.id === folder.key)
    ? folder.label
    : (labels.find((l) => l.id === folder.key)?.name ?? "Mail");
  useTabTitle(tabTitle(query ? `Search: ${query}` : folderName, accountEmail));

  const pinnedLabels: FolderEntry[] = pinnedIds
    .map((id) => userLabelObjects.find((l) => l.id === id))
    .filter((l): l is Label => !!l)
    .map((l) => ({ key: l.id, label: l.name, labelIds: [l.id], color: l.color }));

  const userLabels: FolderEntry[] = userLabelObjects
    .filter((l) => !pinnedIds.includes(l.id))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((l) => ({ key: l.id, label: l.name, labelIds: [l.id], color: l.color }));

  // Read inside refreshUnreadCount without making it (and so load()) change
  // identity every time a label is pinned or unpinned.
  const pinnedIdsRef = useRef<string[]>([]);

  const refreshUnreadCount = useCallback(() => {
    const labels = pinnedIdsRef.current.join(",");
    apiFetch<{ count: number; labels: Record<string, number> }>(
      `/api/gmail/unread-count${labels ? `?labels=${encodeURIComponent(labels)}` : ""}`
    )
      .then((data) => {
        setUnreadCount(data.count);
        setCachedUnreadCount(data.count);
        setLabelUnread(data.labels);
        setCachedLabelUnread(data.labels);
      })
      .catch(() => {
        // Non-critical — the badges just keep their last values.
      });
  }, []);

  // Optimistic badge update for a local read/unread/trash change; Gmail's
  // own counts replace it once the change has been saved.
  function adjustUnreadCount(delta: number, labelDeltas: Record<string, number> = {}) {
    if (delta !== 0) {
      setUnreadCount((c) => {
        if (c === null) return c;
        const next = Math.max(0, c + delta);
        setCachedUnreadCount(next);
        return next;
      });
    }
    if (Object.values(labelDeltas).some((d) => d !== 0)) {
      setLabelUnread((prev) => {
        const next = { ...prev };
        for (const [id, d] of Object.entries(labelDeltas)) {
          if (id in next) next[id] = Math.max(0, next[id] + d);
        }
        setCachedLabelUnread(next);
        return next;
      });
    }
  }

  // Unread counts of the pinned labels in a set of messages, so a local
  // change can adjust each label's badge.
  function pinnedUnread(list: MessageSummary[]): Record<string, number> {
    return Object.fromEntries(
      pinnedIds.map((id) => [id, list.filter((m) => countsAsUnreadIn(m, id)).length])
    );
  }

  useEffect(() => {
    const cached = getCachedUnreadCount();
    const cachedLabels = getCachedLabelUnread();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- show the last known counts instantly
    if (cached !== null) setUnreadCount(cached);
    if (cachedLabels) setLabelUnread(cachedLabels);
  }, []);

  // Runs on mount and whenever the pinned labels change (including once
  // they've loaded), so newly pinned labels get their count.
  useEffect(() => {
    pinnedIdsRef.current = pinnedIds;
    refreshUnreadCount();
  }, [pinnedIds, refreshUnreadCount]);

  // Keep the URL in step with the open folder/search, so Back from an email
  // or a reload returns to the same list.
  useEffect(() => {
    window.history.replaceState(null, "", inboxPath(folder.key, query));
  }, [folder.key, query]);

  const load = useCallback(
    async (
      opts: { append?: boolean; pageToken?: string; force?: boolean; silent?: boolean } = {}
    ) => {
      const cacheKey = messagesCacheKey(folder.labelIds, query);

      if (!opts.append && !opts.force) {
        const cached = getCachedMessages(cacheKey);
        if (cached && isFresh(cached.fetchedAt)) {
          setMessages(cached.messages);
          setNextPageToken(cached.nextPageToken);
          setLoading(false);
          return;
        }
      }

      setSuppressPopup(!!opts.append || !!opts.silent);
      setLoading(true);
      if (!opts.append) setSelected(new Set());
      try {
        const params = new URLSearchParams();
        if (folder.labelIds) params.set("labelIds", folder.labelIds.join(","));
        if (query) params.set("q", query);
        if (opts.pageToken) params.set("pageToken", opts.pageToken);

        const data = await apiFetch<{
          messages: MessageSummary[];
          nextPageToken?: string;
        }>(`/api/gmail/messages?${params.toString()}`);

        let merged = opts.append ? [...messagesRef.current, ...data.messages] : data.messages;
        // In Unread, messages read since the folder was opened stay listed
        // (as read) until a manual refresh or a folder switch.
        if (!opts.append && folder.key === "UNREAD") {
          const kept = getKeptRead();
          if (kept.size) {
            const fetchedIds = new Set(data.messages.map((m) => m.id));
            const previous = getCachedMessages(cacheKey)?.messages ?? messagesRef.current;
            const stillShown = previous.filter(
              (m) => kept.has(m.id) && !fetchedIds.has(m.id) && !m.labelIds.includes("TRASH")
            );
            merged = [...data.messages, ...stillShown].sort(
              (a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0)
            );
          }
        }
        setMessages(merged);
        setNextPageToken(data.nextPageToken);
        setCachedMessages(cacheKey, { messages: merged, nextPageToken: data.nextPageToken });
        if (!opts.append) refreshUnreadCount();
      } catch (err) {
        if (err instanceof ReconnectRequiredClientError) {
          setReconnectNeeded(true);
        } else {
          setActionError(err instanceof Error ? err.message : "Failed to load");
        }
      } finally {
        setLoading(false);
      }
    },
    [folder, query, refreshUnreadCount]
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch-on-change
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folder, query]);

  // Keep the list current in the background while it's open, on the same
  // cadence the cache considers fresh, rather than only refetching whenever
  // the folder/search changes.
  useEffect(() => {
    const interval = setInterval(() => load({ force: true, silent: true }), MESSAGES_MAX_AGE_MS);
    return () => clearInterval(interval);
  }, [load]);

  // Record the order threads appear in this list so the thread view can
  // step to the next/previous one with the arrow keys.
  useEffect(() => {
    try {
      const order = Array.from(new Set(messages.map((m) => m.threadId)));
      sessionStorage.setItem(THREAD_ORDER_KEY, JSON.stringify(order));
    } catch {
      // Best-effort — sessionStorage can throw in some private-browsing modes.
    }
  }, [messages]);

  // Infinite scroll: fetch the next page automatically once the sentinel
  // at the bottom of the list scrolls into view, instead of a manual button.
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = scrollContainerRef.current;
    if (!sentinel || !root || !nextPageToken) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && !loading) {
          load({ append: true, pageToken: nextPageToken });
        }
      },
      { root, rootMargin: "400px" }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [nextPageToken, loading, load]);

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  type RowAction =
    | "markRead"
    | "markUnread"
    | "star"
    | "unstar"
    | "archive"
    | "unarchive"
    | "trash"
    | "untrash"
    | "spam"
    | "unspam";

  // Mirrors the label add/remove the API route applies for each action, so
  // the list can be updated in place instead of doing a full reload (which
  // also meant losing any extra pages loaded via infinite scroll).
  const ROW_ACTION_LABEL_CHANGES: Record<RowAction, { add: string[]; remove: string[] }> = {
    markRead: { add: [], remove: ["UNREAD"] },
    markUnread: { add: ["UNREAD"], remove: [] },
    star: { add: ["STARRED"], remove: [] },
    unstar: { add: [], remove: ["STARRED"] },
    archive: { add: [], remove: ["INBOX"] },
    unarchive: { add: ["INBOX"], remove: [] },
    trash: { add: ["TRASH"], remove: ["INBOX"] },
    untrash: { add: ["INBOX"], remove: ["TRASH"] },
    spam: { add: ["SPAM"], remove: ["INBOX"] },
    unspam: { add: ["INBOX"], remove: ["SPAM"] },
  };

  // Keeps `messages` state and the sessionStorage cache in sync for any
  // local (non-load()) edit — optimistic action or rollback.
  function updateMessagesAndCache(next: MessageSummary[]) {
    setMessages(next);
    patchCachedMessages(messagesCacheKey(folder.labelIds, query), {
      messages: next,
      nextPageToken,
    });
  }

  function applyActionLocally(ids: string[], action: RowAction) {
    const change = ROW_ACTION_LABEL_CHANGES[action];
    const before = messages.filter((m) => ids.includes(m.id));
    const changed = messages
      .map((m) => {
        if (!ids.includes(m.id)) return m;
        const labelIds = Array.from(
          new Set([...m.labelIds.filter((l) => !change.remove.includes(l)), ...change.add])
        );
        return {
          ...m,
          labelIds,
          unread: labelIds.includes("UNREAD"),
          starred: labelIds.includes("STARRED"),
        };
      })
    // If the message no longer matches the folder we're viewing (e.g.
    // archiving it while looking at Inbox), drop it from the list — except
    // that reading something in Unread keeps it there until the next
    // refresh, and trashed/spam mail leaves every folder but Trash/Spam.
    const next = changed.filter((m) => {
      if (!ids.includes(m.id)) return true;
      if (m.labelIds.includes("TRASH") && folder.key !== "TRASH") return false;
      if (m.labelIds.includes("SPAM") && folder.key !== "SPAM") return false;
      const required = (folder.labelIds ?? []).filter(
        (l) => !(folder.key === "UNREAD" && l === "UNREAD")
      );
      return required.every((l) => m.labelIds.includes(l));
    });
    updateMessagesAndCache(next);

    const after = changed.filter((m) => ids.includes(m.id));
    const labelsBefore = pinnedUnread(before);
    const labelsAfter = pinnedUnread(after);
    adjustUnreadCount(
      after.filter(countsAsUnread).length - before.filter(countsAsUnread).length,
      Object.fromEntries(pinnedIds.map((id) => [id, labelsAfter[id] - labelsBefore[id]]))
    );
    if (action === "markRead" || action === "markUnread") {
      setReadInAllCachedMessages(ids, action === "markRead");
    }
    if (action === "markRead" && folder.key === "UNREAD") addKeptRead(ids);
  }

  // Optimistic: the list updates the instant you click, before Gmail has
  // confirmed anything. If the background save fails, the snapshot taken
  // beforehand is restored so the screen never lies about what's actually
  // in your Gmail account.
  async function runAction(ids: string[], action: RowAction) {
    setActionError(null);
    const snapshot = messages;
    applyActionLocally(ids, action);
    setSelected(new Set());
    try {
      await Promise.all(
        ids.map((id) =>
          apiFetch(`/api/gmail/messages/${id}`, {
            method: "PATCH",
            body: JSON.stringify({ action }),
          })
        )
      );
    } catch (err) {
      updateMessagesAndCache(snapshot);
      if (action === "markRead" || action === "markUnread") {
        setReadInAllCachedMessages(ids, action === "markUnread");
      }
      if (err instanceof ReconnectRequiredClientError) {
        setReconnectNeeded(true);
      } else {
        setActionError(
          (err instanceof Error ? err.message : "Action failed") + " — change was undone"
        );
      }
    } finally {
      refreshUnreadCount();
    }
  }

  async function deleteForever(ids: string[]) {
    if (!confirm(`Permanently delete ${ids.length} message(s)? This cannot be undone in Gmail.`)) {
      return;
    }
    setActionError(null);
    const snapshot = messages;
    updateMessagesAndCache(messages.filter((m) => !ids.includes(m.id)));
    const deleted = messages.filter((m) => ids.includes(m.id));
    const labelsDeleted = pinnedUnread(deleted);
    adjustUnreadCount(
      -deleted.filter(countsAsUnread).length,
      Object.fromEntries(pinnedIds.map((id) => [id, -labelsDeleted[id]]))
    );
    setSelected(new Set());
    try {
      await Promise.all(
        ids.map((id) => apiFetch(`/api/gmail/messages/${id}`, { method: "DELETE" }))
      );
    } catch (err) {
      updateMessagesAndCache(snapshot);
      if (err instanceof ReconnectRequiredClientError) {
        setReconnectNeeded(true);
      } else {
        setActionError(
          (err instanceof Error ? err.message : "Delete failed") + " — change was undone"
        );
      }
    } finally {
      refreshUnreadCount();
    }
  }

  // Opening a thread marks it read (the thread view saves that to Gmail);
  // reflect it here right away so the list and badge are right on return.
  function openThread(m: MessageSummary) {
    const unreadInThread = messages.filter((x) => x.threadId === m.threadId && x.unread).map((x) => x.id);
    if (unreadInThread.length) applyActionLocally(unreadInThread, "markRead");
    setReturnTo(inboxPath(folder.key, query));
    // Always a new tab, so this list stays put. Opened without noopener on
    // purpose: the tab inherits this tab's session state (thread order for
    // the arrow keys, list caches) and can close itself again.
    window.open(`/thread/${m.threadId}`, "_blank");
  }

  // Changes made in an email's tab (star, archive, trash, marking read when
  // it's opened) are applied to this list straight away.
  const remoteActionHandler = useRef<(messageId: string, action: SyncedAction) => void>(() => {});
  useEffect(() => {
    remoteActionHandler.current = (messageId, action) => {
      const shown = messages.find((m) => m.id === messageId);
      const alreadyApplied =
        shown &&
        ((action === "markRead" && !shown.unread) ||
          (action === "star" && shown.starred) ||
          (action === "unstar" && !shown.starred));
      if (shown && !alreadyApplied) applyActionLocally([messageId], action);
      else if (!shown && action === "markRead") setReadInAllCachedMessages([messageId], true);
      refreshUnreadCount();
    };
  });
  useEffect(() => onMessageAction((id, action) => remoteActionHandler.current(id, action)), []);

  // A folder created from an email's tab appears in this sidebar right away.
  useEffect(
    () =>
      onLabelsChanged(() => {
        apiFetch<{ labels: Label[] }>("/api/gmail/labels")
          .then((data) => {
            setLabels(data.labels);
            setCachedLabels(data.labels);
          })
          .catch(() => {});
      }),
    []
  );

  function selectFolder(f: FolderEntry) {
    if (f.key !== folder.key) clearKeptRead();
    setFolder(f);
  }

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/unlock";
  }

  // Shows a blocking spinner for a manual Refresh click specifically —
  // the periodic 60s background refresh stays silent on purpose.
  async function handleManualRefresh() {
    clearKeptRead();
    setManualRefreshing(true);
    try {
      await load({ force: true });
    } finally {
      setManualRefreshing(false);
    }
  }

  if (reconnectNeeded) {
    return (
      <div className="flex flex-1 items-center justify-center bg-paper px-4">
        <div className="text-center max-w-sm">
          <h1 className="text-lg font-semibold text-body">
            Google connection expired
          </h1>
          <p className="mt-2 text-sm text-muted">
            Your Google connection was revoked or expired (for example after a
            Google password change). Reconnect to keep going — your PIN and
            settings stay the same.
          </p>
          <a
            href="/connect?reason=expired"
            className="mt-4 inline-block rounded-full bg-ink text-white px-5 py-2.5 font-medium"
          >
            Reconnect Google
          </a>
        </div>
      </div>
    );
  }

  function PinIcon({ filled }: { filled?: boolean }) {
    return (
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        fill={filled ? "currentColor" : "none"}
        aria-hidden
      >
        <circle cx="12" cy="9" r="4" />
        <line x1="12" y1="13" x2="12" y2="21" />
      </svg>
    );
  }

  // `pinned` is only passed for user labels (Pinned/Labels sections), which
  // is what shows the pin/unpin control — system folders never get one.
  function NavButton({ f, pinned }: { f: FolderEntry; pinned?: boolean }) {
    const isActive = folder.key === f.key;
    // The Unread folder and pinned labels show how many unread messages they
    // hold; a pinned label with unread mail is also shown in bold.
    const count = f.key === "UNREAD" ? unreadCount : pinned ? labelUnread[f.key] : undefined;
    const hasUnread = !!count && count > 0;
    return (
      <div
        className={`group flex items-center rounded-lg text-sm ${
          isActive
            ? "bg-white text-ink-deep font-medium shadow-sm"
            : "text-muted hover:bg-white/60 hover:text-body"
        }`}
      >
        <button
          onClick={() => selectFolder(f)}
          className="flex items-center gap-2.5 flex-1 min-w-0 text-left px-3 py-2 truncate"
        >
          {f.color !== undefined && (
            <span
              className="h-2 w-2 rounded-full shrink-0"
              style={{ background: f.color ?? "var(--color-line)" }}
            />
          )}
          <span
            className={`min-w-0 truncate ${pinned && hasUnread ? "font-semibold text-body" : ""}`}
          >
            {f.label}
          </span>
          {hasUnread && (
            <span className="ml-auto shrink-0 text-xs font-medium tabular-nums text-ink">
              {count.toLocaleString()}
            </span>
          )}
        </button>
        {pinned !== undefined && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              togglePin(f.key, pinned);
            }}
            className={`shrink-0 pr-2.5 text-muted hover:text-ink-deep ${
              pinned ? "" : "opacity-0 group-hover:opacity-100"
            }`}
            aria-label={pinned ? "Unpin label" : "Pin label to top"}
            title={pinned ? "Unpin" : "Pin to top"}
          >
            <PinIcon filled={pinned} />
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-1 min-h-0 bg-paper">
      {composeOpen && (
        <ComposeModal onClose={() => setComposeOpen(false)} onSent={() => load({ force: true })} />
      )}

      {loading && !suppressPopup && (
        <LoadingOverlay
          message={
            manualRefreshing
              ? "Refreshing inbox…"
              : messages.length === 0
                ? "Loading inbox…"
                : "Loading…"
          }
        />
      )}

      {/* Sidebar */}
      <aside className="w-56 shrink-0 bg-surface-2 flex flex-col p-4 gap-4 overflow-y-auto">
        <button
          onClick={() => setComposeOpen(true)}
          className="rounded-full bg-ink hover:bg-ink-deep text-white font-medium py-2.5 px-4 transition-colors"
        >
          Compose
        </button>

        <nav className="flex flex-col gap-1">
          {systemFolders.map((f) => (
            <NavButton key={f.key} f={f} />
          ))}
        </nav>

        {pinnedLabels.length > 0 && (
          <div>
            <p className="px-3 mb-1 text-xs font-semibold uppercase tracking-wide text-muted">
              Pinned
            </p>
            <nav className="flex flex-col gap-1">
              {pinnedLabels.map((f) => (
                <NavButton key={f.key} f={f} pinned />
              ))}
            </nav>
          </div>
        )}

        {userLabels.length > 0 && (
          <div>
            <p className="px-3 mb-1 text-xs font-semibold uppercase tracking-wide text-muted">
              Labels
            </p>
            <nav className="flex flex-col gap-1">
              {userLabels.map((f) => (
                <NavButton key={f.key} f={f} pinned={false} />
              ))}
            </nav>
          </div>
        )}

        <div className="mt-auto text-xs text-muted flex flex-col gap-2">
          {accountEmail && <span className="truncate">{accountEmail}</span>}
          <a
            href="/api/auth/google/start"
            title="Sign in to Google again, e.g. to switch account or renew a revoked connection"
            className="text-left hover:text-body"
          >
            Refresh connection
          </a>
          <button onClick={logout} className="text-left hover:text-body">
            Lock
          </button>
        </div>
      </aside>

      {/* Main */}
      <div className="flex-1 min-w-0 flex flex-col bg-surface">
        <div className="flex items-center gap-3 p-3 border-b border-line">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (searchInput !== query) clearKeptRead();
              setQuery(searchInput);
            }}
            className="flex-1"
          >
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search mail"
              className="w-full rounded-full bg-surface-2 px-4 py-2 text-sm outline-none text-body placeholder:text-muted focus:ring-1 focus:ring-ink"
            />
          </form>
          <button
            onClick={handleManualRefresh}
            disabled={manualRefreshing}
            className="text-sm text-muted hover:text-body disabled:opacity-50"
          >
            Refresh
          </button>
        </div>

        {selected.size > 0 && (
          <div className="flex items-center gap-4 px-3 py-2 border-b border-line bg-surface-2 text-sm">
            <span className="text-muted">{selected.size} selected</span>
            <button onClick={() => runAction([...selected], "archive")} className="text-ink hover:text-ink-deep hover:underline">
              Archive
            </button>
            <button onClick={() => runAction([...selected], "trash")} className="text-ink hover:text-ink-deep hover:underline">
              Trash
            </button>
            <button onClick={() => runAction([...selected], "markRead")} className="text-ink hover:text-ink-deep hover:underline">
              Mark read
            </button>
            <button onClick={() => runAction([...selected], "markUnread")} className="text-ink hover:text-ink-deep hover:underline">
              Mark unread
            </button>
            {folder.key === "TRASH" && (
              <button
                onClick={() => deleteForever([...selected])}
                className="text-seal-deep hover:underline"
              >
                Delete forever
              </button>
            )}
          </div>
        )}

        {actionError && (
          <p className="px-3 py-2 text-sm text-seal-deep">{actionError}</p>
        )}

        <div ref={scrollContainerRef} className="flex-1 overflow-y-auto">
          {messages.length === 0 && loading ? null : messages.length === 0 ? (
            <p className="p-6 text-center text-sm text-muted">No messages</p>
          ) : (
            <ul>
              {messages.map((m) => (
                <li
                  key={m.id}
                  className="flex items-center gap-3 px-3 py-2.5 border-b border-line cursor-pointer hover:bg-surface-2"
                  onClick={() => openThread(m)}
                >
                  <input
                    type="checkbox"
                    checked={selected.has(m.id)}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => toggleSelect(m.id)}
                    className="accent-ink"
                  />
                  {m.unread ? (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        runAction([m.id], "markRead");
                      }}
                      className="shrink-0 p-1 -m-1"
                      aria-label="Mark as read"
                      title="Mark as read"
                    >
                      <span className="block h-1.5 w-1.5 rounded-full bg-ink" />
                    </button>
                  ) : (
                    <span className="w-1.5 shrink-0" aria-hidden />
                  )}
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      runAction([m.id], m.starred ? "unstar" : "star");
                    }}
                    className={m.starred ? "text-seal" : "text-line hover:text-seal-deep"}
                    aria-label="star"
                  >
                    ★
                  </button>
                  <span
                    className={`w-40 shrink-0 truncate text-sm ${
                      m.unread ? "font-semibold text-body" : "text-muted"
                    }`}
                  >
                    {fromName(m.from)}
                  </span>
                  <span className="flex-1 min-w-0 truncate text-sm">
                    <span className={m.unread ? "font-semibold text-body" : "text-muted"}>
                      {m.subject}
                    </span>
                    <span className="text-muted"> — {m.snippet}</span>
                  </span>
                  <span className="w-24 shrink-0 text-right text-xs text-muted">
                    {m.date ? new Date(m.date).toLocaleDateString() : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {nextPageToken && (
            <div ref={sentinelRef} className="p-4 text-center text-sm text-muted">
              {loading && messages.length > 0 ? "Loading more…" : ""}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
