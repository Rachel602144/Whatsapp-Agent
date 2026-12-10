import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { MessageContent } from "../components/MessageContent";
import { formatDate, formatDateTime, formatRupees, formatTime, humanize, relativeTime, usePolling } from "../format";
import type { ConversationDetail, ConversationListItem, Draft, LeadStage } from "../types";
import { LEAD_STAGES } from "../types";

function contactLabel(item: { display_name?: string | null; profile_name?: string | null; phone_number?: string | null; username?: string | null }): string {
  return item.display_name ?? item.profile_name ?? (item.phone_number ? `+${item.phone_number}` : item.username ? `@${item.username}` : "Guest");
}

export function InboxPage() {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const { data: conversations, error } = usePolling(() => api.get<ConversationListItem[]>("/api/conversations"), 4000, []);

  useEffect(() => {
    if (selectedId === null && conversations && conversations.length > 0) setSelectedId(conversations[0]!.id);
  }, [conversations, selectedId]);

  return (
    <div className="inbox">
      <aside className="conversation-list">
        {error && <div className="error-text">{error}</div>}
        {conversations?.length === 0 && (
          <div className="empty-state">
            No conversations yet.
            <br />
            Try the <a href="#simulator">Simulator</a>.
          </div>
        )}
        {conversations?.map((item) => (
          <button key={item.id} className={`conversation-row ${selectedId === item.id ? "selected" : ""}`} onClick={() => setSelectedId(item.id)}>
            <div className="conversation-row-top">
              <span className="conversation-name">{contactLabel(item)}</span>
              <span className="muted small">{relativeTime(item.last_message_at)}</span>
            </div>
            <div className="conversation-preview">
              {item.last_message_direction === "outbound" && <span className="muted">You: </span>}
              {item.last_message_text?.slice(0, 80) ?? ""}
            </div>
            <div className="conversation-tags">
              <span className={`stage stage-${item.lead_stage}`}>{humanize(item.lead_stage)}</span>
              {item.pending_drafts > 0 && <span className="tag tag-draft">draft to approve</span>}
              {item.handoff_open && <span className="tag tag-handoff">needs human</span>}
              {item.bot_paused && !item.handoff_open && <span className="tag">bot paused</span>}
            </div>
          </button>
        ))}
      </aside>
      <section className="conversation-panel">
        {selectedId === null ? <div className="empty-state">Pick a conversation.</div> : <ConversationView key={selectedId} contactId={selectedId} />}
      </section>
    </div>
  );
}

function DraftCard({ draft, onDone }: { draft: Draft; onDone: () => Promise<void> }) {
  const [text, setText] = useState(draft.bodyText);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const act = async (action: "approve" | "discard") => {
    setBusy(true);
    setError(null);
    try {
      if (action === "approve") await api.post(`/api/drafts/${draft.id}/approve`, { text: text === draft.bodyText ? null : text });
      else await api.post(`/api/drafts/${draft.id}/discard`);
      await onDone();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="draft-card">
      <div className="draft-header">
        <strong>✍️ Drafted by the bot{draft.kind === "follow_up" ? " (follow-up)" : ""}</strong>
        <span className="muted small">{formatDateTime(draft.createdAt)}</span>
      </div>
      <textarea value={text} onChange={(event) => setText(event.target.value)} rows={Math.min(8, Math.max(3, text.split("\n").length + 1))} />
      {draft.pendingActionDescriptions.length > 0 && (
        <ul className="draft-actions">
          {draft.pendingActionDescriptions.map((description) => (
            <li key={description}>⚡ Also: {description}</li>
          ))}
        </ul>
      )}
      {error && <div className="error-text">{error}</div>}
      <div className="button-row">
        <button className="primary" disabled={busy} onClick={() => act("approve")}>
          {busy ? "Sending…" : "Approve & send"}
        </button>
        <button disabled={busy} onClick={() => act("discard")}>
          Discard
        </button>
      </div>
    </div>
  );
}

function ConversationView({ contactId }: { contactId: number }) {
  const { data, error, reload } = usePolling(() => api.get<ConversationDetail>(`/api/conversations/${contactId}`), 3000, [contactId]);
  const [replyText, setReplyText] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const messagesEnd = useRef<HTMLDivElement>(null);
  const messageCount = data?.messages.length ?? 0;

  useEffect(() => {
    messagesEnd.current?.scrollIntoView({ block: "end" });
  }, [messageCount]);

  if (error && !data) return <div className="error-text padded">{error}</div>;
  if (!data) return <div className="empty-state">Loading…</div>;
  const { contact } = data;
  const pendingDrafts = data.drafts.filter((draft) => draft.status === "pending");

  const run = async (work: () => Promise<unknown>) => {
    setActionError(null);
    try {
      await work();
      await reload();
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const sendReply = () =>
    run(async () => {
      await api.post(`/api/conversations/${contactId}/reply`, { text: replyText });
      setReplyText("");
    });

  return (
    <div className="conversation-view">
      <div className="conversation-header">
        <div>
          <div className="conversation-title">{contact.displayName ?? contact.profileName ?? "Guest"}</div>
          <div className="muted small">
            {contact.phoneNumber ? `+${contact.phoneNumber}` : contact.username ? `@${contact.username}` : contact.whatsAppUserId}
            {contact.displayName && contact.profileName && contact.displayName !== contact.profileName ? ` · WhatsApp name: ${contact.profileName}` : ""}
          </div>
        </div>
        <div className="header-controls">
          <select value={contact.leadStage} onChange={(event) => run(() => api.post(`/api/conversations/${contactId}/lead-stage`, { stage: event.target.value as LeadStage }))}>
            {LEAD_STAGES.map((stage) => (
              <option key={stage} value={stage}>
                {humanize(stage)}
              </option>
            ))}
          </select>
          <button onClick={() => run(() => api.post(`/api/conversations/${contactId}/bot`, { paused: !contact.botPaused }))}>
            {contact.botPaused ? "Resume bot" : "Pause bot"}
          </button>
        </div>
      </div>

      {contact.handoffOpen && (
        <div className="handoff-banner">
          🙋 Needs a human: {contact.handoffReason}
          <button onClick={() => run(() => api.post(`/api/conversations/${contactId}/resolve-handoff`))}>Mark resolved, resume bot</button>
        </div>
      )}
      {actionError && <div className="error-text padded">{actionError}</div>}

      <div className="conversation-body">
        <div className="messages">
          {data.messages.map((message) => (
            <div key={message.id} className={`bubble-row ${message.direction === "inbound" ? "from-guest" : "from-resort"}`}>
              <div className={`bubble ${message.direction} author-${message.author} ${message.deliveryStatus === "failed" ? "failed" : ""}`}>
                {message.direction === "outbound" && (
                  <div className="bubble-author">{message.author === "bot" ? "🤖 Bot" : message.author === "staff" ? "👤 Staff" : "⚙️ Automatic"}</div>
                )}
                <MessageContent message={message} />
                <div className="bubble-meta">
                  {formatTime(message.createdAt)}
                  {message.direction === "outbound" && <span className={`ticks ticks-${message.deliveryStatus}`}>{message.deliveryStatus === "read" ? "✓✓" : message.deliveryStatus === "delivered" ? "✓✓" : message.deliveryStatus === "sent" ? "✓" : message.deliveryStatus === "failed" ? "✕" : "…"}</span>}
                </div>
                {message.deliveryStatus === "failed" && <div className="bubble-error">Not delivered: {message.errorDetail}</div>}
              </div>
            </div>
          ))}
          <div ref={messagesEnd} />
        </div>

        <aside className="guest-sidebar">
          <h4>Quotes</h4>
          {data.quotes.length === 0 && <p className="muted small">None yet</p>}
          {data.quotes.slice(0, 4).map((quote) => (
            <div key={quote.id} className="side-item">
              <strong>#{quote.id}</strong> {quote.quoteKind === "room_stay" ? `Stay ${formatDate(quote.checkInDate)} → ${formatDate(quote.checkOutDate)}` : `Event ${formatDate(quote.eventDate)} (${humanize(quote.eventSlot ?? "")})`}
              <div className="small">
                List {formatRupees(quote.listTotalRupees)} · Offered <strong>{formatRupees(quote.offeredTotalRupees)}</strong>
                <span className="muted"> · floor {formatRupees(quote.floorTotalRupees)}</span>
              </div>
            </div>
          ))}
          <h4>Bookings</h4>
          {data.bookings.length === 0 && <p className="muted small">None yet</p>}
          {data.bookings.map((booking) => (
            <div key={booking.id} className="side-item">
              <strong>#{booking.id}</strong> <span className={`status status-${booking.status}`}>{humanize(booking.status)}</span>
              <div className="small">
                {booking.bookingKind === "room_stay" ? `${formatDate(booking.checkInDate)} → ${formatDate(booking.checkOutDate)}` : `${formatDate(booking.eventDate)}, ${humanize(booking.eventSlot ?? "")}`}
                <br />
                {formatRupees(booking.totalRupees)} · advance {formatRupees(booking.advanceRupees)}
              </div>
            </div>
          ))}
          <h4>Visits & calls</h4>
          {data.visits.length === 0 && <p className="muted small">None</p>}
          {data.visits.map((visit) => (
            <div key={visit.id} className="side-item small">
              {visit.visitType === "site_visit" ? "🏡 Site visit" : "📞 Call"} · {formatDateTime(visit.scheduledFor)} · {humanize(visit.status)}
            </div>
          ))}
        </aside>
      </div>

      <div className="composer-area">
        {pendingDrafts.map((draft) => (
          <DraftCard key={draft.id} draft={draft} onDone={reload} />
        ))}
        <div className="composer">
          <textarea
            placeholder={data.withinCustomerServiceWindow ? "Reply as staff…" : "The guest wrote more than 24h ago. WhatsApp only allows approved templates now."}
            disabled={!data.withinCustomerServiceWindow}
            value={replyText}
            onChange={(event) => setReplyText(event.target.value)}
            rows={2}
          />
          <button className="primary" disabled={!replyText.trim() || !data.withinCustomerServiceWindow} onClick={sendReply}>
            Send
          </button>
        </div>
      </div>
    </div>
  );
}
