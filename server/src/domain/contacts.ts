import type { DatabaseExecutor } from "../db/database.js";
import { queryOneRow, queryOptionalRow } from "../db/database.js";

export type LeadStage = "new" | "engaged" | "quoted" | "negotiating" | "payment_pending" | "booked" | "lost";

export interface Contact {
  id: number;
  whatsAppUserId: string | null;
  phoneNumber: string | null;
  username: string | null;
  profileName: string | null;
  displayName: string | null;
  isStaff: boolean;
  botPaused: boolean;
  handoffOpen: boolean;
  handoffReason: string | null;
  leadStage: LeadStage;
  lastInboundAt: Date | null;
  lastOutboundAt: Date | null;
  followUpsSent: number;
  createdAt: Date;
}

interface ContactRow {
  id: number;
  whatsapp_user_id: string | null;
  phone_number: string | null;
  username: string | null;
  profile_name: string | null;
  display_name: string | null;
  is_staff: boolean;
  bot_paused: boolean;
  handoff_open: boolean;
  handoff_reason: string | null;
  lead_stage: LeadStage;
  last_inbound_at: Date | null;
  last_outbound_at: Date | null;
  follow_ups_sent: number;
  created_at: Date;
}

function mapContactRow(row: ContactRow): Contact {
  return {
    id: row.id,
    whatsAppUserId: row.whatsapp_user_id,
    phoneNumber: row.phone_number,
    username: row.username,
    profileName: row.profile_name,
    displayName: row.display_name,
    isStaff: row.is_staff,
    botPaused: row.bot_paused,
    handoffOpen: row.handoff_open,
    handoffReason: row.handoff_reason,
    leadStage: row.lead_stage,
    lastInboundAt: row.last_inbound_at,
    lastOutboundAt: row.last_outbound_at,
    followUpsSent: row.follow_ups_sent,
    createdAt: row.created_at,
  };
}

/** The name to use with the guest: the name they gave us, else their WhatsApp profile name. */
export function guestNameForConversation(contact: Contact): string | null {
  return contact.displayName ?? contact.profileName ?? null;
}

export function describeContactForStaff(contact: Contact): string {
  const name = guestNameForConversation(contact) ?? "Unknown guest";
  const handle = contact.phoneNumber ? `+${contact.phoneNumber}` : contact.username ? `@${contact.username}` : contact.whatsAppUserId ?? "";
  return `${name} (${handle})`;
}

export async function findContactById(database: DatabaseExecutor, contactId: number): Promise<Contact | null> {
  const row = await queryOptionalRow<ContactRow>(database, "select * from contacts where id = $1", [contactId]);
  return row ? mapContactRow(row) : null;
}

export async function requireContact(database: DatabaseExecutor, contactId: number): Promise<Contact> {
  const contact = await findContactById(database, contactId);
  if (!contact) throw new Error(`Contact ${contactId} not found`);
  return contact;
}

export interface WhatsAppIdentity {
  phoneNumber: string | null;
  whatsAppUserId: string | null;
  profileName: string | null;
  username: string | null;
}

/**
 * Finds or creates the contact for an incoming WhatsApp identity.
 * Since 2026, WhatsApp always sends a business-scoped user id (BSUID), and sends the phone
 * number only when it may share it. So match on the BSUID first, then the phone number,
 * and fill in whichever one is missing.
 */
export async function upsertContactFromWhatsAppIdentity(
  database: DatabaseExecutor,
  identity: WhatsAppIdentity,
  staffPhoneNumbers: readonly string[],
  retryAfterConflict = true,
): Promise<{ contact: Contact; isNew: boolean }> {
  if (!identity.phoneNumber && !identity.whatsAppUserId) {
    throw new Error("A WhatsApp identity needs a phone number or a business-scoped user id.");
  }
  const isStaff = identity.phoneNumber !== null && staffPhoneNumbers.includes(identity.phoneNumber);

  const byUserId = identity.whatsAppUserId
    ? await queryOptionalRow<ContactRow>(database, "select * from contacts where whatsapp_user_id = $1", [identity.whatsAppUserId])
    : null;
  const byPhone =
    !byUserId && identity.phoneNumber
      ? await queryOptionalRow<ContactRow>(database, "select * from contacts where phone_number = $1", [identity.phoneNumber])
      : null;
  const existing = byUserId ?? byPhone;

  if (existing) {
    const updated = await queryOneRow<ContactRow>(
      database,
      `update contacts set
         whatsapp_user_id = coalesce(whatsapp_user_id, $2),
         phone_number = coalesce(phone_number, $3),
         profile_name = coalesce($4, profile_name),
         username = coalesce($5, username),
         is_staff = is_staff or $6
       where id = $1
       returning *`,
      [existing.id, identity.whatsAppUserId, identity.phoneNumber, identity.profileName, identity.username, isStaff],
    );
    return { contact: mapContactRow(updated), isNew: false };
  }

  // Two webhooks for a brand-new guest can arrive at the same moment. If the other one created
  // the row first, the insert does nothing and the lookup is run again.
  const created = await database.query<ContactRow>(
    `insert into contacts (whatsapp_user_id, phone_number, profile_name, username, is_staff)
     values ($1, $2, $3, $4, $5)
     on conflict do nothing
     returning *`,
    [identity.whatsAppUserId, identity.phoneNumber, identity.profileName, identity.username, isStaff],
  );
  const createdRow = created.rows[0];
  if (createdRow) return { contact: mapContactRow(createdRow), isNew: true };
  if (retryAfterConflict) return upsertContactFromWhatsAppIdentity(database, identity, staffPhoneNumbers, false);
  throw new Error("Could not create or find the contact after a conflicting insert");
}

/** Staff alert recipients are addressed by phone number. Creates their contact row if needed. */
export async function findOrCreateStaffContactByPhone(database: DatabaseExecutor, phoneNumber: string): Promise<Contact> {
  const existing = await queryOptionalRow<ContactRow>(database, "select * from contacts where phone_number = $1", [phoneNumber]);
  if (existing) {
    if (!existing.is_staff) {
      const updated = await queryOneRow<ContactRow>(database, "update contacts set is_staff = true where id = $1 returning *", [existing.id]);
      return mapContactRow(updated);
    }
    return mapContactRow(existing);
  }
  const created = await queryOneRow<ContactRow>(
    database,
    "insert into contacts (phone_number, is_staff, profile_name) values ($1, true, 'Resort staff') returning *",
    [phoneNumber],
  );
  return mapContactRow(created);
}

export async function recordInboundActivity(database: DatabaseExecutor, contactId: number, receivedAt: Date): Promise<void> {
  await database.query(
    `update contacts set
       last_inbound_at = greatest(coalesce(last_inbound_at, $2), $2),
       follow_ups_sent = 0,
       lead_stage = case when lead_stage = 'new' then 'engaged' else lead_stage end
     where id = $1`,
    [contactId, receivedAt],
  );
}

export async function recordOutboundActivity(database: DatabaseExecutor, contactId: number, sentAt: Date): Promise<void> {
  await database.query("update contacts set last_outbound_at = $2 where id = $1", [contactId, sentAt]);
}

const leadStageOrder: Record<LeadStage, number> = {
  new: 0,
  engaged: 1,
  quoted: 2,
  negotiating: 3,
  payment_pending: 4,
  booked: 5,
  lost: -1,
};

/** Moves a lead forward. It never moves a lead backwards, except to explicitly mark it lost. */
export async function advanceLeadStage(database: DatabaseExecutor, contactId: number, stage: LeadStage): Promise<void> {
  const current = await queryOptionalRow<{ lead_stage: LeadStage }>(database, "select lead_stage from contacts where id = $1", [contactId]);
  if (!current) return;
  if (stage === "lost" || leadStageOrder[stage] > leadStageOrder[current.lead_stage]) {
    await database.query("update contacts set lead_stage = $2 where id = $1", [contactId, stage]);
  }
}

export async function setLeadStage(database: DatabaseExecutor, contactId: number, stage: LeadStage): Promise<void> {
  await database.query("update contacts set lead_stage = $2 where id = $1", [contactId, stage]);
}

export async function setDisplayName(database: DatabaseExecutor, contactId: number, displayName: string): Promise<void> {
  await database.query("update contacts set display_name = $2 where id = $1", [contactId, displayName.trim().slice(0, 80)]);
}

export async function openHandoff(database: DatabaseExecutor, contactId: number, reason: string, pauseBot: boolean): Promise<void> {
  await database.query(
    "update contacts set handoff_open = true, handoff_reason = $2, bot_paused = bot_paused or $3 where id = $1",
    [contactId, reason.slice(0, 500), pauseBot],
  );
}

export async function resolveHandoff(database: DatabaseExecutor, contactId: number): Promise<void> {
  await database.query("update contacts set handoff_open = false, handoff_reason = null, bot_paused = false where id = $1", [contactId]);
}

export async function setBotPaused(database: DatabaseExecutor, contactId: number, paused: boolean): Promise<void> {
  await database.query("update contacts set bot_paused = $2 where id = $1", [contactId, paused]);
}

export async function incrementFollowUpsSent(database: DatabaseExecutor, contactId: number): Promise<void> {
  await database.query("update contacts set follow_ups_sent = follow_ups_sent + 1 where id = $1", [contactId]);
}
