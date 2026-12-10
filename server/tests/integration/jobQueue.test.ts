import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { upsertContactFromWhatsAppIdentity } from "../../src/domain/contacts.js";
import { claimDueJobs, enqueueJob, markJobFailed, scheduleAgentReply } from "../../src/jobs/jobQueue.js";
import type { TestHarness } from "./harness.js";
import { createTestHarness } from "./harness.js";

describe("job queue", () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await createTestHarness();
  });
  afterEach(async () => {
    await harness.close();
  });

  async function newContact(phoneNumber: string) {
    return (await upsertContactFromWhatsAppIdentity(harness.database, { phoneNumber, whatsAppUserId: null, profileName: null, username: null }, [])).contact;
  }

  it("keeps one pending reply per guest and pushes it back on each new message", async () => {
    const guest = await newContact("919800000101");
    const now = harness.now();
    await scheduleAgentReply(harness.database, guest.id, new Date(now.getTime() + 15_000));
    await scheduleAgentReply(harness.database, guest.id, new Date(now.getTime() + 30_000));
    const pending = await harness.database.query<{ run_at: Date }>("select run_at from scheduled_jobs where status = 'pending'");
    expect(pending.rows).toHaveLength(1);
    expect(pending.rows[0]!.run_at.getTime()).toBe(now.getTime() + 30_000);
  });

  it("doesn't start a guest's next reply while their previous one is still running", async () => {
    const guest = await newContact("919800000102");
    const otherGuest = await newContact("919800000103");
    const now = harness.now();
    await scheduleAgentReply(harness.database, guest.id, now);
    expect(await claimDueJobs(harness.database, now, 5)).toHaveLength(1);

    await scheduleAgentReply(harness.database, guest.id, now);
    await scheduleAgentReply(harness.database, otherGuest.id, now);
    const claimed = await claimDueJobs(harness.database, now, 5);
    expect(claimed.map((job) => job.contactId)).toEqual([otherGuest.id]);
  });

  it("retries with backoff, then gives up", async () => {
    const job = await enqueueJob(harness.database, { jobType: "hold_expiry", contactId: null, referenceId: 1, runAt: harness.now() });
    let [claimed] = await claimDueJobs(harness.database, harness.now(), 1);
    expect(await markJobFailed(harness.database, claimed!, "boom", harness.now())).toBe("retrying");
    const retry = await harness.database.query<{ run_at: Date; status: string }>("select run_at, status from scheduled_jobs where id = $1", [job.id]);
    expect(retry.rows[0]).toMatchObject({ status: "pending" });
    expect(retry.rows[0]!.run_at.getTime()).toBe(harness.now().getTime() + 30_000);

    harness.advanceMinutes(1);
    [claimed] = await claimDueJobs(harness.database, harness.now(), 1);
    expect(await markJobFailed(harness.database, claimed!, "boom", harness.now())).toBe("retrying");
    harness.advanceMinutes(2);
    [claimed] = await claimDueJobs(harness.database, harness.now(), 1);
    expect(await markJobFailed(harness.database, claimed!, "boom", harness.now())).toBe("failed");
  });
});
