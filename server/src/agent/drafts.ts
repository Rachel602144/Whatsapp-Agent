import type { AppContext } from "../appContext.js";
import { queryOptionalRow } from "../db/database.js";
import { markOffersAsSent } from "../domain/bookings.js";
import { loadCatalog } from "../domain/catalog.js";
import { findContactById, incrementFollowUpsSent } from "../domain/contacts.js";
import { loadSettings } from "../domain/settings.js";
import { deliverReply, scheduleFollowUpIfUseful } from "./runAgentTurn.js";
import type { PendingAction, ToolExecutionContext } from "./toolExecutor.js";
import { executeAgentTool } from "./toolExecutor.js";

export interface Draft {
  id: number;
  contactId: number;
  kind: "reply" | "follow_up";
  bodyText: string;
  pendingActions: PendingAction[];
  status: "pending" | "sent" | "discarded" | "superseded";
  createdAt: Date;
  decidedAt: Date | null;
}

interface DraftRow {
  id: number;
  contact_id: number;
  kind: Draft["kind"];
  body_text: string;
  pending_actions: PendingAction[];
  status: Draft["status"];
  created_at: Date;
  decided_at: Date | null;
}

function mapDraftRow(row: DraftRow): Draft {
  return {
    id: row.id,
    contactId: row.contact_id,
    kind: row.kind,
    bodyText: row.body_text,
    pendingActions: row.pending_actions ?? [],
    status: row.status,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

export async function listDraftsForContact(app: AppContext, contactId: number): Promise<Draft[]> {
  const result = await app.database.query<DraftRow>("select * from drafts where contact_id = $1 order by created_at desc limit 20", [contactId]);
  return result.rows.map(mapDraftRow);
}

export function describePendingAction(action: PendingAction): string {
  const input = action.input as Record<string, unknown>;
  switch (action.toolName) {
    case "create_booking_hold_and_request_payment":
      return `Hold quote #${String(input.quote_id)} for ${String(input.guest_name)} and start collecting the advance`;
    case "book_site_visit_or_call":
      return `Book a ${input.visit_type === "site_visit" ? "site visit" : "call"} at ${String(input.date_time)}`;
    case "send_resort_location":
      return "Send the resort location pin";
    case "send_photos":
      return `Send photos of ${String(input.subject).replace("_", " ")} #${String(input.id)}`;
  }
}

export type DraftApprovalResult = { ok: true; messagesSent: number } | { ok: false; error: string };

/**
 * Staff approved a drafted reply, possibly after editing it. Runs the queued actions first
 * (so a failed hold stops the reply going out), then sends the text and any cards.
 */
export async function approveDraft(app: AppContext, draftId: number, editedText: string | null): Promise<DraftApprovalResult> {
  // Claiming the draft and recording its prices together means a new reply starting now can't take them back.
  const claimed = await app.database.withTransaction(async (transaction) => {
    const row = await queryOptionalRow<DraftRow>(
      transaction,
      "update drafts set status = 'sent', decided_at = now() where id = $1 and status = 'pending' returning *",
      [draftId],
    );
    if (row) await markOffersAsSent(transaction, row.contact_id);
    return row;
  });
  if (!claimed) return { ok: false, error: "This draft was already handled or replaced by a newer one." };
  const draft = mapDraftRow(claimed);
  const contact = await findContactById(app.database, draft.contactId);
  if (!contact) return { ok: false, error: "Guest not found." };

  const settings = await loadSettings(app.database);
  const catalog = await loadCatalog(app.database, { activeOnly: true });
  const context: ToolExecutionContext = {
    app,
    settings,
    catalog,
    contact,
    executionMode: "execute",
    queuedGuestMessages: [],
    pendingActions: [],
  };

  for (const action of draft.pendingActions) {
    const result = await executeAgentTool(action.toolName, action.input, context);
    if (result.isError) {
      await app.database.query("update drafts set status = 'pending', decided_at = null where id = $1", [draftId]);
      return { ok: false, error: `Could not ${describePendingAction(action).toLowerCase()}: ${result.content}` };
    }
  }

  const text = (editedText ?? draft.bodyText).trim();
  const delivery = await deliverReply(app, settings, contact, text, context.queuedGuestMessages, { approvedFromDraftId: draftId });
  if (delivery.sent === 0 && delivery.failed > 0) {
    return { ok: false, error: "WhatsApp did not accept the message. Check the conversation for the error (for example, the 24-hour window closed)." };
  }
  if (draft.kind === "follow_up") await incrementFollowUpsSent(app.database, contact.id);
  await scheduleFollowUpIfUseful(app, settings, contact.id);
  return { ok: true, messagesSent: delivery.sent };
}

export async function discardDraft(app: AppContext, draftId: number): Promise<boolean> {
  const result = await app.database.query("update drafts set status = 'discarded', decided_at = now() where id = $1 and status = 'pending'", [draftId]);
  return (result.rowCount ?? 0) > 0;
}
