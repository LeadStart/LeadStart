#!/usr/bin/env node
/**
 * Tests for deleting a sending inbox (src/lib/mailboxes/delete.ts, task #1201
 * from LeadStart App's queue): the Google Workspace user goes first, then the
 * inbox is kept as status 'deleted' with its sends, out of its campaigns, its
 * live enrollments unpinned. A Google error changes nothing in LeadStart.
 * Runs against a small in-memory stand-in for the Supabase client and a fake
 * Workspace; no network, no DB.
 * Run: npx tsx scripts/test-mailbox-delete.ts
 */
import { deleteMailbox, type DeleteMailboxDeps } from "../src/lib/mailboxes/delete.ts";
import { GoogleConfigError } from "../src/lib/google/auth.ts";

let pass = 0;
let fail = 0;
const failures: string[] = [];

function check(ok: boolean, msg: string, detail = "") {
  if (ok) {
    pass++;
    console.log(`  ✓ ${msg}`);
  } else {
    fail++;
    failures.push(msg);
    console.log(`  ✗ ${msg}${detail ? ` (${detail})` : ""}`);
  }
}

// ---- A tiny in-memory Supabase: select / update / delete with eq, neq, in ----
type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

function fakeAdmin(tables: Tables) {
  return {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      let op: { kind: "select" } | { kind: "update"; patch: Row } | { kind: "delete" } = { kind: "select" };
      const rows = () => (tables[table] ??= []);
      const run = () => {
        const hit = rows().filter((r) => filters.every((f) => f(r)));
        if (op.kind === "update") for (const r of hit) Object.assign(r, op.patch);
        if (op.kind === "delete") tables[table] = rows().filter((r) => !hit.includes(r));
        return { data: op.kind === "select" ? hit.map((r) => ({ ...r })) : null, error: null };
      };
      const q = {
        select: () => q,
        update: (patch: Row) => ((op = { kind: "update", patch }), q),
        delete: () => ((op = { kind: "delete" }), q),
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
        neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), q),
        in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), q),
        maybeSingle: async () => {
          const { data } = run();
          return { data: data?.[0] ?? null, error: null };
        },
        then: (res: (v: { data: Row[] | null; error: null }) => unknown) => res(run()),
      };
      return q;
    },
  };
}

const ORG = "org-1";
const MB = "mb-1";

function world(status = "active"): Tables {
  return {
    native_mailboxes: [
      { id: MB, organization_id: ORG, email_address: "daniel@clean.example", domain_id: "dom-1", status, deleted_at: null, last_error: "old", last_error_at: "x", health_paused_at: null },
      { id: "mb-2", organization_id: ORG, email_address: "other@clean.example", domain_id: "dom-1", status: "active" },
    ],
    sending_domains: [{ id: "dom-1", organization_id: ORG, workspace_id: "ws-9" }],
    campaign_mailboxes: [
      { campaign_id: "c-1", mailbox_id: MB },
      { campaign_id: "c-2", mailbox_id: MB },
      { campaign_id: "c-1", mailbox_id: "mb-2" },
    ],
    campaign_enrollments: [
      { id: "e-active", status: "active", native_mailbox_id: MB },
      { id: "e-paused", status: "paused", native_mailbox_id: MB },
      { id: "e-done", status: "completed", native_mailbox_id: MB },
      { id: "e-replied", status: "replied", native_mailbox_id: MB },
      { id: "e-other", status: "active", native_mailbox_id: "mb-2" },
    ],
    native_sends: [
      { id: 1, mailbox_id: MB, campaign_id: "c-1" },
      { id: 2, mailbox_id: MB, campaign_id: "c-2" },
    ],
  };
}

function deps(deleteUser: (email: string) => Promise<{ deleted: boolean }>, calls: { email?: string; workspaceId?: string | null }[]): DeleteMailboxDeps {
  return {
    now: () => new Date("2026-12-03T20:00:00Z"),
    loadWorkspace: (async (_admin: unknown, _org: string, opts?: { workspaceId?: string | null }) => ({
      directory: {
        deleteUser: async (email: string) => {
          calls.push({ email, workspaceId: opts?.workspaceId ?? null });
          return deleteUser(email);
        },
      },
    })) as unknown as DeleteMailboxDeps["loadWorkspace"],
  };
}

const mailbox = (t: Tables, id = MB) => t.native_mailboxes.find((r) => r.id === id)!;
const snapshot = (t: Tables) => JSON.stringify(t);

async function main() {
  console.log("Deletes the Google user, keeps the inbox and its sends");
  {
    const t = world();
    const calls: { email?: string; workspaceId?: string | null }[] = [];
    const res = await deleteMailbox(fakeAdmin(t) as never, ORG, MB, deps(async () => ({ deleted: true }), calls));
    check(res.ok && res.googleDeleted === true && !res.alreadyDeleted, "result: ok, Google user deleted", JSON.stringify(res));
    check(calls.length === 1 && calls[0].email === "daniel@clean.example", "Google is asked to delete the inbox's address");
    check(calls[0]?.workspaceId === "ws-9", "on the Workspace its domain belongs to");
    check(mailbox(t).status === "deleted", "the inbox stays, as status 'deleted'");
    check(mailbox(t).deleted_at === "2026-12-03T20:00:00.000Z", "deleted_at is stamped");
    check(mailbox(t).last_error === null && mailbox(t).last_error_at === null, "its old error is cleared");
    check(t.native_sends.length === 2, "its sends are kept");
    check(!t.campaign_mailboxes.some((r) => r.mailbox_id === MB), "it leaves every campaign's pool");
    check(t.campaign_mailboxes.some((r) => r.mailbox_id === "mb-2"), "other inboxes stay in their pools");
    const pin = (id: string) => t.campaign_enrollments.find((e) => e.id === id)!.native_mailbox_id;
    check(pin("e-active") === null && pin("e-paused") === null, "enrollments that may still send are unpinned");
    check(pin("e-done") === MB && pin("e-replied") === MB, "finished enrollments keep it as a record");
    check(pin("e-other") === "mb-2", "another inbox's enrollments are untouched");
    check(mailbox(t, "mb-2").status === "active", "the other inbox is untouched");
  }

  console.log("A Google error changes nothing in LeadStart");
  {
    const t = world();
    const before = snapshot(t);
    const res = await deleteMailbox(
      fakeAdmin(t) as never,
      ORG,
      MB,
      deps(async () => {
        throw new Error("Directory 403: Not Authorized to access this resource/api");
      }, []),
    );
    check(!res.ok && res.status === 502, "result: 502", JSON.stringify(res));
    check(!res.ok && res.error.includes("daniel@clean.example") && res.error.includes("Nothing was changed"), "the error names the inbox and says nothing changed");
    check(snapshot(t) === before, "every table is as it was");
  }

  console.log("Google user already gone (404)");
  {
    const t = world();
    const res = await deleteMailbox(fakeAdmin(t) as never, ORG, MB, deps(async () => ({ deleted: false }), []));
    check(res.ok && res.googleDeleted === false, "result: ok, googleDeleted false");
    check(mailbox(t).status === "deleted", "the inbox is still marked deleted");
  }

  console.log("Google not configured for the org");
  {
    const t = world();
    const res = await deleteMailbox(fakeAdmin(t) as never, ORG, MB, {
      now: () => new Date("2026-12-03T20:00:00Z"),
      loadWorkspace: (async () => {
        throw new GoogleConfigError("No Google Workspace is configured.");
      }) as unknown as DeleteMailboxDeps["loadWorkspace"],
    });
    check(res.ok && res.googleDeleted === null, "result: ok, googleDeleted null");
    check(mailbox(t).status === "deleted", "the inbox is marked deleted");
  }

  console.log("Already deleted: Google isn't asked again, the clean-up finishes");
  {
    const t = world("deleted");
    const calls: { email?: string }[] = [];
    const res = await deleteMailbox(fakeAdmin(t) as never, ORG, MB, deps(async () => ({ deleted: true }), calls));
    check(res.ok && res.alreadyDeleted, "result: ok, alreadyDeleted");
    check(calls.length === 0, "Google is not called");
    check(!t.campaign_mailboxes.some((r) => r.mailbox_id === MB), "a pool link left from a part-done run is removed");
    check(mailbox(t).deleted_at === null, "its first deleted_at isn't overwritten");
  }

  console.log("Not found, or another org's inbox");
  {
    const t = world();
    const before = snapshot(t);
    const calls: { email?: string }[] = [];
    const missing = await deleteMailbox(fakeAdmin(t) as never, ORG, "nope", deps(async () => ({ deleted: true }), calls));
    const foreign = await deleteMailbox(fakeAdmin(t) as never, "org-2", MB, deps(async () => ({ deleted: true }), calls));
    check(!missing.ok && missing.status === 404, "an unknown id is a 404");
    check(!foreign.ok && foreign.status === 404, "another org's inbox is a 404");
    check(calls.length === 0 && snapshot(t) === before, "Google isn't called and nothing changes");
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

void main();
