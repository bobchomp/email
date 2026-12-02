"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { MessageDetail } from "@/lib/gmail";
import { apiFetch, ReconnectRequiredClientError } from "@/lib/api-client";
import { THREAD_ORDER_KEY } from "../../inbox/InboxClient";
import { getReturnTo } from "@/lib/inbox-cache";
import { announceLabelsChanged, announceMessageAction, closeTabOr } from "@/lib/tab-sync";
import FolderPicker, { type FolderChange } from "@/components/FolderPicker";
import { tabTitle, useTabTitle } from "@/lib/use-tab-title";
import InlineComposer from "./InlineComposer";
import { buildRecipients, type ComposeMode } from "@/lib/reply-compose";
import LoadingOverlay from "@/components/LoadingOverlay";
import { EMAIL_FRAME_SANDBOX, makeLinksOpenInNewTab } from "@/lib/email-frame";
import { formatBytes } from "@/lib/upload-limits";

function getThreadOrder(): string[] {
  try {
    const raw = sessionStorage.getItem(THREAD_ORDER_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export default function ThreadClient({
  threadId,
  accountEmail,
}: {
  threadId: string;
  accountEmail: string | null;
}) {
  const router = useRouter();
  const [messages, setMessages] = useState<MessageDetail[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  // Browsers only let a page close a tab it opened itself, so Close is only
  // offered when the inbox opened this one (not a pasted link or bookmark).
  const [canCloseTab, setCanCloseTab] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- window.opener is only known in the browser
    setCanCloseTab(!!window.opener);
  }, []);
  const [composerFor, setComposerFor] = useState<{
    messageId: string;
    mode: ComposeMode;
  } | null>(null);

  // "<subject> | you@example.com" — the latest message's subject, as shown
  // in the header.
  const subject = messages.length ? messages[messages.length - 1].subject : null;
  useTabTitle(tabTitle(subject ?? (error ? "Email" : "Loading…"), accountEmail));

  async function load() {
    setLoading(true);
    try {
      const data = await apiFetch<{ messages: MessageDetail[] }>(
        `/api/gmail/thread/${threadId}`
      );
      setMessages(data.messages);
      // Mark the thread's messages as read, mirroring Gmail's own behavior.
      const unread = data.messages.filter((m) => m.unread);
      await Promise.all(
        unread.map((m) =>
          apiFetch(`/api/gmail/messages/${m.id}`, {
            method: "PATCH",
            body: JSON.stringify({ action: "markRead" }),
          }).then(() => announceMessageAction(m.id, "markRead"))
        )
      );
    } catch (err) {
      if (err instanceof ReconnectRequiredClientError) {
        window.location.href = "/connect?reason=expired";
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load thread");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch-on-mount
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId]);

  // Left/Right arrow steps to the previous/next thread in whichever list
  // (folder or search) this one was opened from.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (composerFor) return; // reply/forward composer open

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      const order = getThreadOrder();
      const index = order.indexOf(threadId);
      if (index === -1) return;

      if (e.key === "ArrowLeft" && index > 0) {
        router.push(`/thread/${order[index - 1]}`);
      } else if (e.key === "ArrowRight" && index < order.length - 1) {
        router.push(`/thread/${order[index + 1]}`);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [threadId, composerFor, router]);

  // After Archive/Trash/Move this email is done with: close its tab if the
  // inbox opened it (the inbox is still open behind it), else go back.
  function leave() {
    closeTabOr(() => router.push(getReturnTo()));
  }

  const closeFolderPicker = useCallback(() => setFolderPickerOpen(false), []);

  function onFoldersChanged(change: FolderChange) {
    setFolderPickerOpen(false);
    announceLabelsChanged();
    if (change.move) {
      // Out of the Inbox, like Archive: update the inbox tab, then leave.
      for (const m of messages) announceMessageAction(m.id, "archive");
      leave();
      return;
    }
    setMessages((prev) =>
      prev.map((m) => ({
        ...m,
        labelIds: Array.from(
          new Set([...m.labelIds.filter((l) => !change.remove.includes(l)), ...change.add])
        ),
      }))
    );
  }

  // Spam applies to the whole conversation, as in Gmail. Once it's in Spam
  // (or back out with "Not spam") this email is done with, like Archive.
  async function setSpam(spam: boolean) {
    try {
      await apiFetch(`/api/gmail/thread/${threadId}/spam`, {
        method: "POST",
        body: JSON.stringify({ spam }),
      });
      for (const m of messages) announceMessageAction(m.id, spam ? "spam" : "unspam");
      leave();
    } catch (err) {
      if (err instanceof ReconnectRequiredClientError) {
        window.location.href = "/connect?reason=expired";
      }
    }
  }

  async function act(id: string, action: "star" | "unstar" | "archive" | "trash") {
    try {
      await apiFetch(`/api/gmail/messages/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ action }),
      });
      announceMessageAction(id, action);
      if (action === "archive" || action === "trash") {
        leave();
      } else {
        load();
      }
    } catch (err) {
      if (err instanceof ReconnectRequiredClientError) {
        window.location.href = "/connect?reason=expired";
      }
    }
  }


  if (loading && messages.length === 0) {
    return (
      <div className="flex-1 min-h-0 bg-paper">
        <LoadingOverlay message="Loading thread…" />
      </div>
    );
  }
  if (error) {
    return <p className="p-6 text-center text-sm text-seal-deep">{error}</p>;
  }

  const last = messages[messages.length - 1];
  // Gmail's API returns a thread oldest-first; show newest-first instead.
  const displayMessages = [...messages].reverse();

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-paper">
      {loading && <LoadingOverlay message="Loading…" />}

      <div className="flex items-center gap-3 p-3 border-b border-line bg-surface">
        <button
          onClick={() => router.push(getReturnTo())}
          className="text-sm text-muted hover:text-body"
        >
          ← Back
        </button>
        {canCloseTab && (
          <button
            onClick={() => window.close()}
            title="Close this tab"
            className="flex items-center gap-1 text-sm text-muted hover:text-body"
          >
            <span aria-hidden>✕</span> Close
          </button>
        )}
        <h1 className="flex-1 min-w-0 truncate font-medium text-body">
          {last?.subject}
        </h1>
        {last && (
          <div className="flex gap-3 text-sm text-muted">
            <div className="relative">
              <button
                onClick={() => setFolderPickerOpen((open) => !open)}
                aria-expanded={folderPickerOpen}
                className="flex items-center gap-1.5 hover:text-body"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
                  <path d="M12 11v5M9.5 13.5h5" />
                </svg>
                Add to folder
              </button>
              {folderPickerOpen && (
                <FolderPicker
                  threadId={threadId}
                  // Folders apply to the whole conversation; a folder counts
                  // as "in" if any message in it has the label.
                  currentLabelIds={Array.from(
                    new Set(messages.flatMap((m) => m.labelIds.filter((l) => /^Label_\d+$/.test(l))))
                  )}
                  onDone={onFoldersChanged}
                  onClose={closeFolderPicker}
                />
              )}
            </div>
            <button
              onClick={() => act(last.id, last.starred ? "unstar" : "star")}
              className={last.starred ? "text-seal" : "hover:text-body"}
            >
              {last.starred ? "★ Starred" : "☆ Star"}
            </button>
            <button onClick={() => act(last.id, "archive")} className="hover:text-body">
              Archive
            </button>
            {messages.some((m) => m.labelIds.includes("SPAM")) ? (
              <button onClick={() => setSpam(false)} title="Move back to the Inbox" className="hover:text-body">
                Not spam
              </button>
            ) : (
              <button onClick={() => setSpam(true)} title="Report as spam" className="hover:text-body">
                Spam
              </button>
            )}
            <button onClick={() => act(last.id, "trash")} className="text-seal-deep hover:underline">
              Trash
            </button>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-4">
        {displayMessages.map((m) => (
          <div key={m.id} className="rounded-xl border border-line bg-surface p-4">
            <div className="flex items-baseline justify-between gap-2 mb-2">
              <div className="min-w-0">
                <p className="font-medium text-body truncate">{m.from}</p>
                <p className="text-xs text-muted truncate">To: {m.to}</p>
              </div>
              <span className="text-xs text-muted shrink-0">
                {m.date ? new Date(m.date).toLocaleString() : ""}
              </span>
            </div>

            {m.body.html ? (
              <iframe
                sandbox={EMAIL_FRAME_SANDBOX}
                srcDoc={makeLinksOpenInNewTab(m.body.html)}
                className={`w-full border-0 ${
                  m.id === last.id
                    ? "h-[calc(100dvh_-_220px)] min-h-[280px]"
                    : "h-[300px]"
                }`}
              />
            ) : (
              <pre className="whitespace-pre-wrap font-sans text-sm text-body">
                {m.body.text || m.snippet}
              </pre>
            )}

            {m.attachments.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {m.attachments.map((a) => (
                  <a
                    key={a.attachmentId}
                    href={`/api/gmail/messages/${m.id}/attachments/${a.attachmentId}`}
                    download={a.filename}
                    className="flex items-center gap-2 rounded-lg border border-line bg-surface-2 px-3 py-2 text-sm text-body hover:bg-ink-soft"
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden
                      className="shrink-0 text-muted"
                    >
                      <path d="M21.44 11.05 12.25 20.24a5 5 0 0 1-7.07-7.07l9.19-9.19a3.34 3.34 0 0 1 4.71 4.71l-9.2 9.19a1.67 1.67 0 0 1-2.36-2.36l8.49-8.48" />
                    </svg>
                    <span className="truncate max-w-48">{a.filename}</span>
                    <span className="text-muted text-xs shrink-0">{formatBytes(a.size)}</span>
                  </a>
                ))}
              </div>
            )}

            <div className="mt-3 flex gap-4 text-sm">
              <button
                onClick={() => setComposerFor({ messageId: m.id, mode: "reply" })}
                className="text-ink hover:text-ink-deep font-medium"
              >
                Reply
              </button>
              {buildRecipients("replyAll", m, accountEmail).cc && (
                <button
                  onClick={() => setComposerFor({ messageId: m.id, mode: "replyAll" })}
                  className="text-ink hover:text-ink-deep font-medium"
                >
                  Reply all
                </button>
              )}
              <button
                onClick={() => setComposerFor({ messageId: m.id, mode: "forward" })}
                className="text-ink hover:text-ink-deep font-medium"
              >
                Forward
              </button>
            </div>

            {composerFor?.messageId === m.id && (
              <InlineComposer
                // Switching Reply → Forward etc. must start a fresh composer
                // (recipients, quote preview), not keep the old mode's state.
                key={composerFor.mode}
                mode={composerFor.mode}
                message={m}
                selfEmail={accountEmail}
                onClose={() => setComposerFor(null)}
                onSent={load}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
