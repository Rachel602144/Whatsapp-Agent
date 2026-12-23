import type Anthropic from "@anthropic-ai/sdk";
import type { AppContext } from "../appContext.js";
import type { Quote } from "../domain/bookings.js";
import { findQuoteForContact, listBookingsForContact, listRecentQuotesForContact, markOffersAsSent, undoUnsentOffers } from "../domain/bookings.js";
import type { Catalog } from "../domain/catalog.js";
import { loadCatalog } from "../domain/catalog.js";
import type { Contact } from "../domain/contacts.js";
import { findContactById, incrementFollowUpsSent, openHandoff } from "../domain/contacts.js";
import { isWithinCustomerServiceWindow, moveOutOfQuietHours, todayInResortTimeZone } from "../domain/dates.js";
import type { StoredMessage } from "../domain/messages.js";
import { listRecentMessages } from "../domain/messages.js";
import type { ResortSettings } from "../domain/settings.js";
import { effectiveAutomationMode, loadSettings } from "../domain/settings.js";
import { listOpenVisitsForContact } from "../domain/siteVisits.js";
import { raiseTeamAlert } from "../domain/teamAlerts.js";
import { cancelPendingJobs, enqueueJob } from "../jobs/jobQueue.js";
import { fallBackToPaymentLink } from "../payments/paymentService.js";
import { sendMessageToContact, sendTextToContact } from "../whatsapp/sender.js";
import { computeAdvanceAmount } from "../domain/pricing.js";
import { describeQuoteForGuest, detectPriceRequest, removeImitatedFactLines } from "./priceRequest.js";
import { correctWeekdayNames, detectGuestLanguage, languageNote, toWhatsAppFormatting, type GuestLanguage } from "./guestText.js";
import { buildDynamicSystemPrompt, buildStableSystemPrompt, type GuestStateForPrompt } from "./systemPrompt.js";
import { agentTools } from "./toolDefinitions.js";
import type { PendingAction, QueuedGuestMessage, ToolExecutionContext } from "./toolExecutor.js";
import { executeAgentTool } from "./toolExecutor.js";

export type AgentTrigger = { kind: "reply" } | { kind: "follow_up"; hoursSinceLastGuestMessage: number };

export type AgentTurnOutcome =
  | { kind: "skipped"; reason: string }
  | { kind: "sent"; messagesSent: number; messagesFailed: number }
  | { kind: "drafted"; draftId: number }
  | { kind: "failed"; reason: string };

const TRANSCRIPT_MESSAGE_LIMIT = 40;
const MAXIMUM_TOOL_ROUNDS = 8;
const NO_FOLLOW_UP_MARKER = "NO_FOLLOW_UP";

type MessageParam = Anthropic.Messages.MessageParam;

/** Turns the stored WhatsApp history into alternating user/assistant turns for the model. */
export function buildTranscript(messages: readonly StoredMessage[]): MessageParam[] {
  const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
  for (const message of messages) {
    if (message.direction === "outbound" && message.deliveryStatus === "failed") continue;
    const role = message.direction === "inbound" ? "user" : "assistant";
    const text =
      message.author === "staff"
        ? `[Sent by resort staff] ${message.bodyText}`
        : message.author === "system"
          ? `[Automatic message] ${message.bodyText}`
          : message.bodyText;
    if (!text.trim()) continue;
    const previous = turns.at(-1);
    if (previous && previous.role === role) {
      previous.text = `${previous.text}\n\n${text}`;
    } else {
      turns.push({ role, text });
    }
  }
  if (turns[0]?.role === "assistant") {
    turns.unshift({ role: "user", text: "[The resort started this conversation.]" });
  }
  return turns.map((turn) => ({ role: turn.role, content: turn.text }));
}

async function loadGuestState(app: AppContext, contact: Contact, catalog: Catalog): Promise<GuestStateForPrompt> {
  const allRoomTypes = new Map(catalog.roomTypes.map((roomType) => [roomType.id, roomType.name]));
  const allSpaces = new Map(catalog.eventSpaces.map((space) => [space.id, space.name]));
  const allPackages = new Map(catalog.cateringPackages.map((pack) => [pack.id, pack.name]));
  const [quotes, bookings, visits] = await Promise.all([
    listRecentQuotesForContact(app.database, contact.id, 3),
    listBookingsForContact(app.database, contact.id),
    listOpenVisitsForContact(app.database, contact.id, app.clock()),
  ]);
  return {
    contact,
    quotes: quotes.map((quote) => ({
      quote,
      names: {
        roomTypeName: quote.roomTypeId ? allRoomTypes.get(quote.roomTypeId) : undefined,
        eventSpaceName: quote.eventSpaceId ? allSpaces.get(quote.eventSpaceId) : undefined,
        cateringPackageName: quote.cateringPackageId ? allPackages.get(quote.cateringPackageId) : undefined,
      },
    })),
    bookings: bookings.slice(0, 5).map((booking) => ({
      booking,
      names: {
        roomTypeName: booking.roomTypeId ? allRoomTypes.get(booking.roomTypeId) : undefined,
        eventSpaceName: booking.eventSpaceId ? allSpaces.get(booking.eventSpaceId) : undefined,
      },
    })),
    visits,
  };
}

function extractText(content: readonly Anthropic.Messages.ContentBlock[]): string {
  return content
    .filter((block): block is Anthropic.Messages.TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

interface ConversationResult {
  replyText: string;
  queuedGuestMessages: QueuedGuestMessage[];
  pendingActions: PendingAction[];
}

/** A guest message asking for a lower price, and the quote it applies to. */
interface PriceRequestForTurn {
  quote: Quote;
  requestedTotalRupees: number | null;
}

/** Everything the guest wrote since the bot or staff last replied. */
function latestGuestText(history: readonly StoredMessage[]): string {
  return guestMessagesSinceLastReply(history).join("\n");
}

/** Every guest message that arrived after the bot's or staff's last reply, oldest first. */
function guestMessagesSinceLastReply(history: readonly StoredMessage[]): string[] {
  const lastOutboundIndex = history.findLastIndex((message) => message.direction === "outbound");
  return history
    .slice(lastOutboundIndex + 1)
    .filter((message) => message.direction === "inbound")
    .map((message) => message.bodyText);
}

/**
 * When a guest sends several messages before getting a reply (or a draft was discarded), models tend to answer
 * only the first one. This note lists them and says the newest one wins when they disagree.
 */
export function unansweredMessagesNote(messages: readonly string[]): string {
  const numbered = messages.map((text, index) => `${index + 1}. ${text.replace(/\s+/g, " ").trim()}`).join("\n");
  return [
    `UNANSWERED GUEST MESSAGES: the guest sent ${messages.length} messages since the last reply, oldest first:`,
    numbered,
    "Answer all of them in this one reply. When they ask about different stays or details, the LAST message is what the guest wants now: quote that one, and mention the earlier one only if it is still a separate request.",
  ].join("\n");
}

/** The guest's most recent message, even when the bot has replied since (follow-ups use it to keep the language). */
function latestInboundText(history: readonly StoredMessage[]): string {
  return history.findLast((message) => message.direction === "inbound")?.bodyText ?? "";
}

/** The guest's latest quote, if it can still be negotiated: not booked yet, and not for a date that has passed. */
async function findQuoteOpenForNegotiation(app: AppContext, contactId: number): Promise<Quote | null> {
  const [latestQuote] = await listRecentQuotesForContact(app.database, contactId, 1);
  if (!latestQuote) return null;
  const today = todayInResortTimeZone(app.clock());
  const startDate = latestQuote.quoteKind === "room_stay" ? latestQuote.checkInDate : latestQuote.eventDate;
  if (!startDate || startDate < today) return null;
  const bookings = await listBookingsForContact(app.database, contactId);
  const alreadyBooked = bookings.some(
    (booking) => booking.quoteId === latestQuote.id && ["held", "payment_received", "confirmed"].includes(booking.status),
  );
  return alreadyBooked ? null : latestQuote;
}

function priceRequestNote(quote: Quote, negotiationResultJson: string): string {
  return [
    "PRICE REQUEST ALREADY HANDLED",
    `The guest's latest message asks for a lower price on quote #${quote.id}. The booking system has already run respond_to_price_negotiation for it. Result:`,
    negotiationResultJson,
    "Tell the guest exactly this outcome, with offer_formatted as the price, following its guidance. Do not call respond_to_price_negotiation again for this message. Do not create a new quote with other dates, rooms or guest counts to reach the guest's number.",
  ].join("\n");
}

/** Fact lines for every quote this reply created, re-priced or booked, in the order they were touched. */
async function describeTouchedQuotes(
  app: AppContext,
  settings: ResortSettings,
  catalog: Catalog,
  contactId: number,
  quoteIds: readonly number[],
  quotesBeingBooked: ReadonlySet<number>,
): Promise<string[]> {
  const roomTypeNames = new Map(catalog.roomTypes.map((roomType) => [roomType.id, roomType.name]));
  const spaceNames = new Map(catalog.eventSpaces.map((space) => [space.id, space.name]));
  const packageNames = new Map(catalog.cateringPackages.map((pack) => [pack.id, pack.name]));
  const lines: string[] = [];
  for (const quoteId of new Set(quoteIds)) {
    const quote = await findQuoteForContact(app.database, quoteId, contactId);
    if (!quote) continue;
    const advanceRupees = quotesBeingBooked.has(quote.id)
      ? computeAdvanceAmount(quote.quoteKind, quote.offeredTotalRupees, settings.payments)
      : undefined;
    lines.push(
      describeQuoteForGuest(
        quote,
        {
          roomTypeName: quote.roomTypeId ? roomTypeNames.get(quote.roomTypeId) : undefined,
          eventSpaceName: quote.eventSpaceId ? spaceNames.get(quote.eventSpaceId) : undefined,
          cateringPackageName: quote.cateringPackageId ? packageNames.get(quote.cateringPackageId) : undefined,
        },
        { advanceRupees },
      ),
    );
  }
  return lines;
}

/** The tool-use loop: call the model, run the tools it asks for, send back the results, until it answers. */
async function runModelConversation(
  app: AppContext,
  settings: ResortSettings,
  catalog: Catalog,
  contact: Contact,
  transcript: MessageParam[],
  dynamicPrompt: string,
  executionMode: ToolExecutionContext["executionMode"],
  allowTools: boolean,
  priceRequest: PriceRequestForTurn | null,
  guestLanguage: GuestLanguage | null,
  unansweredGuestMessages: readonly string[],
): Promise<ConversationResult> {
  if (!app.llmClient) throw new Error("No AI service has a key, so the bot cannot reply.");
  const toolContext: ToolExecutionContext = {
    app,
    settings,
    catalog,
    contact,
    executionMode,
    queuedGuestMessages: [],
    pendingActions: [],
    quotesTouched: [],
    quotesBeingBooked: [],
    negotiationResultsByQuoteId: new Map(),
  };
  const system: Anthropic.Messages.TextBlockParam[] = [
    { type: "text", text: buildStableSystemPrompt(settings, catalog), cache_control: { type: "ephemeral" } },
    { type: "text", text: dynamicPrompt },
  ];

  // The booking system, not the AI, decides counter offers. The AI only puts the result into words.
  if (priceRequest) {
    const negotiation = await executeAgentTool(
      "respond_to_price_negotiation",
      {
        quote_id: priceRequest.quote.id,
        ...(priceRequest.requestedTotalRupees !== null ? { guest_requested_total_rupees: priceRequest.requestedTotalRupees } : {}),
      },
      toolContext,
    );
    if (!negotiation.isError) system.push({ type: "text", text: priceRequestNote(priceRequest.quote, negotiation.content) });
  }
  if (guestLanguage) system.push({ type: "text", text: languageNote(guestLanguage) });
  if (unansweredGuestMessages.length > 1) {
    system.push({ type: "text", text: unansweredMessagesNote(unansweredGuestMessages) });
  }

  const finishReply = async (modelText: string): Promise<ConversationResult> => {
    const factLines = await describeTouchedQuotes(
      app,
      settings,
      catalog,
      contact.id,
      toolContext.quotesTouched ?? [],
      new Set(toolContext.quotesBeingBooked ?? []),
    );
    const guestText = correctWeekdayNames(toWhatsAppFormatting(removeImitatedFactLines(modelText)), todayInResortTimeZone(app.clock()));
    const replyText = [guestText, factLines.join("\n")].filter((part) => part !== "").join("\n\n");
    return { replyText, queuedGuestMessages: toolContext.queuedGuestMessages, pendingActions: toolContext.pendingActions };
  };
  const messages: MessageParam[] = [...transcript];
  let lastNonEmptyText = "";

  for (let round = 1; round <= MAXIMUM_TOOL_ROUNDS; round += 1) {
    const response = await app.llmClient.createMessage({
      model: app.config.anthropic.model,
      max_tokens: 4096,
      system,
      ...(allowTools ? { tools: agentTools } : {}),
      messages,
      output_config: { effort: app.config.anthropic.effort },
    });
    const text = extractText(response.content);
    if (text) lastNonEmptyText = text;

    if (response.stop_reason === "tool_use") {
      messages.push({ role: "assistant", content: response.content });
      const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        const result = await executeAgentTool(block.name, block.input, toolContext);
        toolResults.push({ type: "tool_result", tool_use_id: block.id, content: result.content, is_error: result.isError });
      }
      if (toolResults.length === 0) throw new Error("The model stopped for tool use but sent no tool calls.");
      messages.push({ role: "user", content: toolResults });
      continue;
    }

    if (response.stop_reason === "end_turn" || response.stop_reason === "stop_sequence") {
      // The model sometimes writes its reply before a tool call and ends with no text, so keep the last text it wrote.
      return finishReply(text || lastNonEmptyText);
    }
    throw new Error(`The model stopped unexpectedly (${response.stop_reason ?? "no stop reason"}).`);
  }

  // Out of tool rounds (a guest asking about several stays at once can need many checks). Ask for the reply now,
  // from the results already in hand, instead of failing: a failed turn is retried from scratch and loses the
  // quotes this turn created.
  const finalResponse = await app.llmClient.createMessage({
    model: app.config.anthropic.model,
    max_tokens: 4096,
    system: [...system, { type: "text", text: TOOL_LIMIT_NOTE }],
    ...(allowTools ? { tools: agentTools, tool_choice: { type: "none" as const } } : {}),
    messages,
    output_config: { effort: app.config.anthropic.effort },
  });
  const finalText = extractText(finalResponse.content) || lastNonEmptyText;
  if (!finalText) throw new Error(`The model was still calling tools after ${MAXIMUM_TOOL_ROUNDS} rounds and wrote no reply.`);
  return finishReply(finalText);
}

const TOOL_LIMIT_NOTE =
  "TOOL LIMIT REACHED: you cannot call any more tools in this reply. Write the reply to the guest now, using only the tool results above. For anything you could not check yet, say you will confirm it in the next message. Never guess a price or availability.";

/** Sends tool-generated messages (payment cards, location pins, photos). Falls back to a payment link if a card fails. */
async function sendQueuedGuestMessages(
  app: AppContext,
  settings: ResortSettings,
  contact: Contact,
  queued: readonly QueuedGuestMessage[],
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  for (const message of queued) {
    const result = await sendMessageToContact(app, contact, message.body, { author: "bot", metadata: message.metadata });
    if (result.ok) {
      sent += 1;
      continue;
    }
    failed += 1;
    const paymentId = typeof message.metadata.paymentId === "number" ? message.metadata.paymentId : null;
    const isPaymentCard = message.body.type === "interactive" && message.body.interactive.type === "order_details";
    if (paymentId !== null && isPaymentCard) {
      const fallback = await fallBackToPaymentLink(app, settings, paymentId);
      if (fallback) {
        const fallbackResult = await sendMessageToContact(app, contact, fallback.body, { author: "bot", metadata: fallback.metadata });
        if (fallbackResult.ok) {
          sent += 1;
          failed -= 1;
          continue;
        }
      }
      await raiseTeamAlert(app, settings, {
        alertType: "system",
        title: "Payment request could not be sent",
        details: `Guest contact #${contact.id}: ${result.errorDetail}. Send payment details manually.`,
        contactId: contact.id,
      });
    }
  }
  return { sent, failed };
}

/** Delivers an approved reply: the text first, then the cards, pins or photos it promised. */
export async function deliverReply(
  app: AppContext,
  settings: ResortSettings,
  contact: Contact,
  replyText: string,
  queuedGuestMessages: readonly QueuedGuestMessage[],
  metadata: Record<string, unknown> = {},
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  if (replyText.trim()) {
    const results = await sendTextToContact(app, contact, replyText, { author: "bot", metadata });
    sent += results.filter((result) => result.ok).length;
    failed += results.filter((result) => !result.ok).length;
  }
  const extra = await sendQueuedGuestMessages(app, settings, contact, queuedGuestMessages);
  return { sent: sent + extra.sent, failed: failed + extra.failed };
}

/** After the bot speaks, queue one follow-up in case the guest goes quiet mid-deal. */
export async function scheduleFollowUpIfUseful(app: AppContext, settings: ResortSettings, contactId: number): Promise<void> {
  const followUps = settings.automation.followUps;
  if (!followUps.enabled || followUps.maxCount === 0) return;
  const contact = await findContactById(app.database, contactId);
  if (!contact || contact.followUpsSent >= followUps.maxCount) return;
  if (!["quoted", "negotiating", "payment_pending"].includes(contact.leadStage)) return;
  const runAt = moveOutOfQuietHours(new Date(app.clock().getTime() + followUps.afterHours * 60 * 60_000));
  const insideWindow = isWithinCustomerServiceWindow(contact.lastInboundAt, runAt, 10);
  if (!insideWindow && !settings.automation.templates.followUp.trim()) return;
  await cancelPendingJobs(app.database, { jobType: "follow_up", contactId });
  await enqueueJob(app.database, { jobType: "follow_up", contactId, runAt, payload: { scheduledAfterOutboundAt: app.clock().toISOString() } });
}

/** Withdraws a waiting draft and any discount in it, so a new reply starts from what the guest has really been told. */
async function startFromWhatTheGuestHasSeen(app: AppContext, contactId: number): Promise<void> {
  await app.database.withTransaction(async (transaction) => {
    await transaction.query("update drafts set status = 'superseded', decided_at = now() where contact_id = $1 and status = 'pending'", [contactId]);
    await undoUnsentOffers(transaction, contactId);
  });
}

async function createDraft(
  app: AppContext,
  contactId: number,
  kind: "reply" | "follow_up",
  bodyText: string,
  pendingActions: readonly PendingAction[],
): Promise<number> {
  return app.database.withTransaction(async (transaction) => {
    await transaction.query("update drafts set status = 'superseded', decided_at = now() where contact_id = $1 and status = 'pending'", [contactId]);
    const result = await transaction.query<{ id: number }>(
      "insert into drafts (contact_id, kind, body_text, pending_actions) values ($1, $2, $3, $4) returning id",
      [contactId, kind, bodyText, JSON.stringify(pendingActions)],
    );
    return result.rows[0]!.id;
  });
}

/**
 * One bot turn for one guest: decide whether to act, run the model with tools, then either send
 * (autopilot) or save a draft for staff approval (suggestive).
 */
export async function runAgentTurn(app: AppContext, contactId: number, trigger: AgentTrigger): Promise<AgentTurnOutcome> {
  const settings = await loadSettings(app.database);
  const mode = effectiveAutomationMode(settings, app.config.whatsApp.mode);
  if (mode === "off") return { kind: "skipped", reason: "automation is off" };

  const contact = await findContactById(app.database, contactId);
  if (!contact) return { kind: "skipped", reason: "contact not found" };
  if (contact.isStaff) return { kind: "skipped", reason: "staff number" };
  if (contact.botPaused || contact.handoffOpen) return { kind: "skipped", reason: "bot paused or handed off for this guest" };
  if (!app.llmClient) return { kind: "skipped", reason: "no AI service configured" };

  const history = await listRecentMessages(app.database, contact.id, TRANSCRIPT_MESSAGE_LIMIT);
  const lastMessage = history.at(-1);
  if (trigger.kind === "reply" && lastMessage?.direction !== "inbound") return { kind: "skipped", reason: "nothing new from the guest" };
  if (trigger.kind === "follow_up" && lastMessage?.direction !== "outbound") return { kind: "skipped", reason: "guest already replied" };

  const transcript = buildTranscript(history);
  if (transcript.length === 0) return { kind: "skipped", reason: "empty conversation" };
  if (trigger.kind === "follow_up") {
    transcript.push({ role: "user", content: "[System note, not from the guest: write the follow-up described in the FOLLOW-UP TASK.]" });
  }

  await startFromWhatTheGuestHasSeen(app, contact.id);
  const catalog = await loadCatalog(app.database, { activeOnly: true });
  const guestState = await loadGuestState(app, contact, catalog);
  const dynamicPrompt = buildDynamicSystemPrompt(app.clock(), guestState, trigger.kind === "follow_up" ? trigger.hoursSinceLastGuestMessage : null);
  const executionMode = mode === "autopilot" ? "execute" : "queue_for_approval";

  let priceRequest: PriceRequestForTurn | null = null;
  if (trigger.kind === "reply") {
    const quote = await findQuoteOpenForNegotiation(app, contact.id);
    const detected = quote ? detectPriceRequest(latestGuestText(history), quote.offeredTotalRupees) : null;
    if (quote && detected) priceRequest = { quote, requestedTotalRupees: detected.requestedTotalRupees };
  }

  let conversation: ConversationResult;
  try {
    conversation = await runModelConversation(
      app,
      settings,
      catalog,
      contact,
      transcript,
      dynamicPrompt,
      executionMode,
      trigger.kind === "reply",
      priceRequest,
      detectGuestLanguage(latestInboundText(history)),
      trigger.kind === "reply" ? guestMessagesSinceLastReply(history) : [],
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    app.logger.error("Agent turn failed", { contactId, error });
    return { kind: "failed", reason };
  }

  const replyText = conversation.replyText.trim();
  if (trigger.kind === "follow_up" && (replyText === "" || replyText.includes(NO_FOLLOW_UP_MARKER))) {
    return { kind: "skipped", reason: "model judged a follow-up unhelpful" };
  }
  if (!replyText && conversation.queuedGuestMessages.length === 0 && conversation.pendingActions.length === 0) {
    return { kind: "skipped", reason: "model had nothing to say" };
  }

  if (mode === "suggestive") {
    const draftId = await createDraft(app, contact.id, trigger.kind === "follow_up" ? "follow_up" : "reply", replyText, conversation.pendingActions);
    return { kind: "drafted", draftId };
  }

  const delivery = await deliverReply(app, settings, contact, replyText, conversation.queuedGuestMessages);
  if (delivery.sent > 0) await markOffersAsSent(app.database, contact.id);
  if (trigger.kind === "follow_up" && delivery.sent > 0) await incrementFollowUpsSent(app.database, contact.id);
  if (delivery.sent > 0) await scheduleFollowUpIfUseful(app, settings, contact.id);
  return { kind: "sent", messagesSent: delivery.sent, messagesFailed: delivery.failed };
}

/** When the bot keeps failing for a guest, hand the chat to the team instead of leaving the guest waiting. */
export async function handOffAfterAgentFailure(app: AppContext, contactId: number, reason: string): Promise<void> {
  const settings = await loadSettings(app.database);
  const contact = await findContactById(app.database, contactId);
  if (!contact) return;
  await openHandoff(app.database, contactId, `Bot could not reply: ${reason}`, true);
  await raiseTeamAlert(app, settings, {
    alertType: "handoff",
    title: "⚠️ Bot could not reply: please answer this guest",
    details: `Contact #${contactId}${contact.profileName ? ` (${contact.profileName})` : ""}. Error: ${reason.slice(0, 300)}`,
    contactId,
  });
}
