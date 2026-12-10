import type { DatabaseExecutor } from "../db/database.js";
import { queryOneRow, queryOptionalRow } from "../db/database.js";

export type VisitType = "site_visit" | "phone_call";
export type VisitStatus = "scheduled" | "confirmed" | "reschedule_requested" | "completed" | "cancelled";

export interface SiteVisit {
  id: number;
  contactId: number;
  visitType: VisitType;
  scheduledFor: Date;
  notes: string;
  status: VisitStatus;
  createdAt: Date;
}

interface SiteVisitRow {
  id: number;
  contact_id: number;
  visit_type: VisitType;
  scheduled_for: Date;
  notes: string;
  status: VisitStatus;
  created_at: Date;
}

function mapSiteVisitRow(row: SiteVisitRow): SiteVisit {
  return {
    id: row.id,
    contactId: row.contact_id,
    visitType: row.visit_type,
    scheduledFor: row.scheduled_for,
    notes: row.notes,
    status: row.status,
    createdAt: row.created_at,
  };
}

export async function createSiteVisit(
  database: DatabaseExecutor,
  input: { contactId: number; visitType: VisitType; scheduledFor: Date; notes: string },
): Promise<SiteVisit> {
  const row = await queryOneRow<SiteVisitRow>(
    database,
    `insert into site_visits (contact_id, visit_type, scheduled_for, notes, status)
     values ($1, $2, $3, $4, 'scheduled') returning *`,
    [input.contactId, input.visitType, input.scheduledFor, input.notes.slice(0, 500)],
  );
  return mapSiteVisitRow(row);
}

export async function findSiteVisit(database: DatabaseExecutor, visitId: number): Promise<SiteVisit | null> {
  const row = await queryOptionalRow<SiteVisitRow>(database, "select * from site_visits where id = $1", [visitId]);
  return row ? mapSiteVisitRow(row) : null;
}

export async function updateSiteVisitStatus(database: DatabaseExecutor, visitId: number, status: VisitStatus): Promise<SiteVisit | null> {
  const row = await queryOptionalRow<SiteVisitRow>(database, "update site_visits set status = $2 where id = $1 returning *", [visitId, status]);
  return row ? mapSiteVisitRow(row) : null;
}

export async function listOpenVisitsForContact(database: DatabaseExecutor, contactId: number, now: Date): Promise<SiteVisit[]> {
  const result = await database.query<SiteVisitRow>(
    `select * from site_visits
     where contact_id = $1 and status in ('scheduled', 'confirmed', 'reschedule_requested')
       and scheduled_for > $2::timestamptz - interval '1 day'
     order by scheduled_for`,
    [contactId, now],
  );
  return result.rows.map(mapSiteVisitRow);
}

export async function listUpcomingVisits(database: DatabaseExecutor, now: Date, limit: number): Promise<Array<SiteVisit & { guestName: string | null }>> {
  const result = await database.query<SiteVisitRow & { guest_name: string | null }>(
    `select sv.*, coalesce(c.display_name, c.profile_name) as guest_name
     from site_visits sv join contacts c on c.id = sv.contact_id
     where sv.scheduled_for > $1::timestamptz - interval '1 day'
     order by sv.scheduled_for limit $2`,
    [now, limit],
  );
  return result.rows.map((row) => ({ ...mapSiteVisitRow(row), guestName: row.guest_name }));
}
