import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api } from "../api";
import { MessageContent } from "../components/MessageContent";
import { formatDateTime, formatTime, humanize, usePolling } from "../format";
import type { SimulatorConversation } from "../types";

const STORAGE_KEY = "v2p-simulator-guest";

function loadSavedGuest(): { phoneNumber: string; profileName: string } {
  try {
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as { phoneNumber: string; profileName: string } | null;
    if (saved?.phoneNumber && saved.profileName) return saved;
  } catch {
    // Storage can be unavailable or hold junk. Fall back to the default test guest.
  }
  return { phoneNumber: "919876500001", profileName: "Test Guest" };
}

const exampleMessages = [
  "Hi, 2 adults ke liye is Saturday 1 night room chahiye",
  "Thoda kam karo na, 4500 mein?",
  "14 Feb ko 300 guests ki shaadi hai, lawn available hai?",
  "Location bhejo",
  "Kal 11 baje site visit kar sakte hain?",
];

export function SimulatorPage() {
  const [guest, setGuest] = useState(loadSavedGuest);
  const [draftGuest, setDraftGuest] = useState(guest);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);

  const { data, reload } = usePolling(
    () => api.get<SimulatorConversation>(`/api/simulator/conversation?phoneNumber=${encodeURIComponent(guest.phoneNumber)}`),
    1500,
    [guest.phoneNumber],
  );
  const messageCount = data?.messages.length ?? 0;
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messageCount]);

  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
      await reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const send = (event?: FormEvent) => {
    event?.preventDefault();
    const message = text.trim();
    if (!message) return;
    setSending(true);
    void run(async () => {
      await api.post("/api/simulator/messages", { ...guest, text: message });
      setText("");
    }).finally(() => setSending(false));
  };

  const tapButton = (buttonId: string, buttonTitle: string) =>
    run(() => api.post("/api/simulator/messages", { ...guest, buttonReply: { id: buttonId, title: buttonTitle } }));

  const pay = (paymentId: number) => run(() => api.post(`/api/simulator/payments/${paymentId}/pay`));

  const switchGuest = (event: FormEvent) => {
    event.preventDefault();
    if (!/^\d{10,15}$/.test(draftGuest.phoneNumber)) {
      setError("Phone number: digits only, with country code (for example 919876500001)");
      return;
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(draftGuest));
    setGuest(draftGuest);
  };

  const payableIds = new Set((data?.openPayments ?? []).map((payment) => payment.id));
  const nextReply = data?.pendingJobs.find((job) => job.job_type === "agent_reply");

  return (
    <div className="simulator">
      <div className="simulator-side">
        <h3>Try the bot like a guest</h3>
        <p className="muted">
          This screen pretends to be a guest's WhatsApp. Messages go through the same code path as real WhatsApp webhooks, and payments through the same
          path as Razorpay and WhatsApp payment webhooks.
        </p>
        <form className="guest-form" onSubmit={switchGuest}>
          <label>
            Guest phone
            <input value={draftGuest.phoneNumber} onChange={(event) => setDraftGuest({ ...draftGuest, phoneNumber: event.target.value.trim() })} />
          </label>
          <label>
            WhatsApp name
            <input value={draftGuest.profileName} onChange={(event) => setDraftGuest({ ...draftGuest, profileName: event.target.value })} />
          </label>
          <button>Switch guest</button>
        </form>
        <div className="button-column">
          <button onClick={() => run(() => api.post("/api/simulator/run-jobs-now", { contactId: data?.contactId ?? null }))}>⏩ Run scheduled jobs now</button>
          <button
            onClick={() =>
              window.confirm("Delete this test conversation, its quotes and bookings?") &&
              run(() => api.delete(`/api/simulator/conversation?phoneNumber=${encodeURIComponent(guest.phoneNumber)}`))
            }
          >
            🗑 Reset this chat
          </button>
        </div>
        <h4>Waiting jobs</h4>
        {data?.pendingJobs.length ? (
          <ul className="job-list">
            {data.pendingJobs.map((job) => (
              <li key={job.id}>
                {humanize(job.job_type)} at {formatDateTime(job.run_at)}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">None</p>
        )}
        <h4>Try saying</h4>
        <div className="example-list">
          {exampleMessages.map((example) => (
            <button key={example} className="example" onClick={() => setText(example)}>
              {example}
            </button>
          ))}
        </div>
      </div>

      <div className="phone">
        <div className="phone-header">
          <span className="phone-avatar">V2</span>
          <div>
            <div className="phone-title">V2 Paradise Resort</div>
            <div className="phone-subtitle">{nextReply ? "typing…" : "Business account"}</div>
          </div>
        </div>
        <div className="phone-chat">
          {data?.messages.length === 0 && <div className="phone-hint">Say hi to start. You are “{guest.profileName}”.</div>}
          {data?.messages.map((message) => (
            <div key={message.id} className={`bubble-row ${message.direction === "inbound" ? "from-me" : "from-business"}`}>
              <div className={`bubble ${message.direction === "inbound" ? "mine" : "theirs"} ${message.deliveryStatus === "failed" ? "failed" : ""}`}>
                <MessageContent message={message} onButtonTap={tapButton} onPay={pay} payablePaymentIds={payableIds} />
                <div className="bubble-meta">{formatTime(message.createdAt)}</div>
                {message.deliveryStatus === "failed" && <div className="bubble-error">Not delivered: {message.errorDetail}</div>}
              </div>
            </div>
          ))}
          {(data?.pendingDrafts ?? 0) > 0 && <div className="phone-hint">📝 The bot drafted a reply. Approve it in the Inbox (suggestive mode).</div>}
          {data?.handoffOpen && <div className="phone-hint">🙋 Handed to the team. The bot is paused for this guest.</div>}
          <div ref={bottom} />
        </div>
        {error && <div className="error-text padded">{error}</div>}
        <form className="phone-composer" onSubmit={send}>
          <input placeholder="Type a message" value={text} onChange={(event) => setText(event.target.value)} />
          <button className="send-button" disabled={sending || !text.trim()} aria-label="Send">
            ➤
          </button>
        </form>
      </div>
    </div>
  );
}
