import type { DatabaseExecutor } from "../db/database.js";
import { queryOneRow } from "../db/database.js";

export type MessageDirection = "inbound" | "outbound";
export type MessageAuthor = "customer" | "bot" | "staff" | "system";
export type DeliveryStatus = "received" | "pending" | "sent" | "delivered" | "read" | "failed";

export interface StoredMessage {
  id: number;
  contactId: number;
  direction: MessageDirection;
  author: MessageAuthor;
  messageType: string;
  bodyText: string;
  payload: unknown;
  whatsAppMessageId: string | null;
  deliveryStatus: DeliveryStatus;
  errorDetail: string | null;
  createdAt: Date;
}

interface MessageRow {
  id: number;
  contact_id: number;
  direction: MessageDirection;
  author: MessageAuthor;
  message_type: string;
  body_text: string;
  payload: unknown;
  whatsapp_message_id: string | null;
  delivery_status: DeliveryStatus;
  error_detail: string | null;
  created_at: Date;
}

function mapMessageRow(row: MessageRow): StoredMessage {
  return {
    id: row.id,
    contactId: row.contact_id,
    direction: row.direction,
    author: row.author,
    messageType: row.message_type,
    bodyText: row.body_text,
    payload: row.payload,
    whatsAppMessageId: row.whatsapp_message_id,
    deliveryStatus: row.delivery_status,
    errorDetail: row.error_detail,
    createdAt: row.created_at,
  };
}

/**
 * Stores an incoming message. Returns null if this WhatsApp message id was already stored,
 * because WhatsApp can deliver the same webhook more than once.
 *
 * `storedAt` is when this server received the message, and it orders the transcript. WhatsApp's
 * own send time goes into the payload instead: a webhook retried hours later must still sort after
 * the bot's earlier replies, or the bot would think there is nothing new to answer.
 */
export async function insertInboundMessage(
  database: DatabaseExecutor,
  input: { contactId: number; messageType: string; bodyText: string; payload: unknown; whatsAppMessageId: string; storedAt: Date },
): Promise<StoredMessage | null> {
  const result = await database.query<MessageRow>(
    `insert into messages (contact_id, direction, author, message_type, body_text, payload, whatsapp_message_id, delivery_status, created_at)
     values ($1, 'inbound', 'customer', $2, $3, $4, $5, 'received', $6)
     on conflict (whatsapp_message_id) do nothing
     returning *`,
    [input.contactId, input.messageType, input.bodyText, JSON.stringify(input.payload ?? null), input.whatsAppMessageId, input.storedAt],
  );
  const row = result.rows[0];
  return row ? mapMessageRow(row) : null;
}

export async function insertPendingOutboundMessage(
  database: DatabaseExecutor,
  input: { contactId: number; author: Exclude<MessageAuthor, "customer">; messageType: string; bodyText: string; payload: unknown; createdAt: Date },
): Promise<StoredMessage> {
  const row = await queryOneRow<MessageRow>(
    database,
    `insert into messages (contact_id, direction, author, message_type, body_text, payload, delivery_status, created_at)
     values ($1, 'outbound', $2, $3, $4, $5, 'pending', $6)
     returning *`,
    [input.contactId, input.author, input.messageType, input.bodyText, JSON.stringify(input.payload ?? null), input.createdAt],
  );
  return mapMessageRow(row);
}

export async function markOutboundMessageSent(database: DatabaseExecutor, messageId: number, whatsAppMessageId: string): Promise<void> {
  await database.query("update messages set delivery_status = 'sent', whatsapp_message_id = $2 where id = $1", [messageId, whatsAppMessageId]);
}

export async function markOutboundMessageFailed(database: DatabaseExecutor, messageId: number, errorDetail: string): Promise<void> {
  await database.query("update messages set delivery_status = 'failed', error_detail = $2 where id = $1", [messageId, errorDetail.slice(0, 2000)]);
}

const deliveryStatusRank: Record<DeliveryStatus, number> = { pending: 0, received: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/** Applies a WhatsApp status update. Statuses can arrive out of order, so never step backwards. */
export async function applyDeliveryStatus(
  database: DatabaseExecutor,
  whatsAppMessageId: string,
  status: "sent" | "delivered" | "read" | "failed",
  errorDetail: string | null,
): Promise<void> {
  const allowedPreviousStatuses = (Object.keys(deliveryStatusRank) as DeliveryStatus[]).filter(
    (previous) => deliveryStatusRank[previous] < deliveryStatusRank[status],
  );
  await database.query(
    `update messages set delivery_status = $2, error_detail = coalesce($3, error_detail)
     where whatsapp_message_id = $1 and direction = 'outbound' and delivery_status = any($4::text[])`,
    [whatsAppMessageId, status, errorDetail, allowedPreviousStatuses],
  );
}

export async function listRecentMessages(database: DatabaseExecutor, contactId: number, limit: number): Promise<StoredMessage[]> {
  const result = await database.query<MessageRow>(
    `select * from (
       select * from messages where contact_id = $1 order by created_at desc, id desc limit $2
     ) recent order by created_at asc, id asc`,
    [contactId, limit],
  );
  return result.rows.map(mapMessageRow);
}

export async function findLatestInboundMessage(database: DatabaseExecutor, contactId: number): Promise<StoredMessage | null> {
  const result = await database.query<MessageRow>(
    "select * from messages where contact_id = $1 and direction = 'inbound' order by created_at desc, id desc limit 1",
    [contactId],
  );
  const row = result.rows[0];
  return row ? mapMessageRow(row) : null;
}
