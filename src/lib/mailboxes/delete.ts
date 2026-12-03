// Deleting a sending inbox (task #1201 from LeadStart App's queue). Its Google
// Workspace user is deleted, which frees the paid seat, and LeadStart keeps the
// inbox as status "deleted" (migration 00143): its send history, its campaigns'
// numbers and the replies it took all stay. Before, the row itself was deleted
// and its native_sends cascaded away with it.
//
// Google goes first. Any Google error other than "already gone" leaves LeadStart
// untouched, so an inbox never reads as deleted while its Google user (and its
// seat) still exists.

import type { createAdminClient } from "@/lib/supabase/admin";
import { loadWorkspaceAdminForOrg } from "@/lib/google/org";
import { GoogleConfigError } from "@/lib/google/auth";

type AdminClient = ReturnType<typeof createAdminClient>;

/** Enrollments that may still send. Their pin to a deleted inbox is dropped
 *  (what the old FK's SET NULL did), so the sender re-homes one with no thread
 *  yet and fails one mid-thread (SEND-36). Finished ones keep it as a record. */
export const UNPIN_ENROLLMENT_STATUSES = ["active", "paused"] as const;

export type DeleteMailboxResult =
  | {
      ok: true;
      email: string;
      /** true = we deleted the Google user; false = it was already gone; null =
       *  Google isn't configured for the org (nothing there to delete). */
      googleDeleted: boolean | null;
      /** The inbox was already marked deleted: nothing was done. */
      alreadyDeleted: boolean;
    }
  | { ok: false; status: 404 | 500 | 502; error: string };

export interface DeleteMailboxDeps {
  loadWorkspace: typeof loadWorkspaceAdminForOrg;
  now: () => Date;
}

const DEFAULT_DEPS: DeleteMailboxDeps = {
  loadWorkspace: loadWorkspaceAdminForOrg,
  now: () => new Date(),
};

export async function deleteMailbox(
  admin: AdminClient,
  organizationId: string,
  mailboxId: string,
  deps: DeleteMailboxDeps = DEFAULT_DEPS,
): Promise<DeleteMailboxResult> {
  const { data: mbRow } = await admin
    .from("native_mailboxes")
    .select("id, email_address, domain_id, status")
    .eq("id", mailboxId)
    .eq("organization_id", organizationId)
    .maybeSingle();
  if (!mbRow) return { ok: false, status: 404, error: "Mailbox not found" };
  const mailbox = mbRow as { id: string; email_address: string; domain_id: string | null; status: string };
  // Already deleted: only the clean-up below runs again (a retry after it
  // failed part-way finishes it).
  if (mailbox.status === "deleted") {
    const cleanup = await detachMailbox(admin, mailbox.id);
    if (cleanup) return cleanup;
    return { ok: true, email: mailbox.email_address, googleDeleted: false, alreadyDeleted: true };
  }

  // Which Workspace owns it? Its domain carries the workspace_id; an inbox with
  // no domain falls back to the org's default Workspace.
  let workspaceId: string | null = null;
  if (mailbox.domain_id) {
    const { data: dom } = await admin
      .from("sending_domains")
      .select("workspace_id")
      .eq("id", mailbox.domain_id)
      .maybeSingle();
    workspaceId = (dom?.workspace_id as string | null) ?? null;
  }

  let googleDeleted: boolean | null = null;
  try {
    const workspace = await deps.loadWorkspace(admin, organizationId, { workspaceId });
    googleDeleted = (await workspace.directory.deleteUser(mailbox.email_address)).deleted;
  } catch (err) {
    if (!(err instanceof GoogleConfigError)) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 502,
        error: `Could not delete ${mailbox.email_address} from Google Workspace: ${msg}. Nothing was changed in LeadStart: try again, or delete the user in Google Admin first.`,
      };
    }
    // Google isn't configured for this org: nothing there to delete.
  }

  // Mark it deleted first, so the sender, the reply poller and every picker
  // drop it at once; then take it out of its campaigns and unpin live sends.
  const nowIso = deps.now().toISOString();
  const { error: markErr } = await admin
    .from("native_mailboxes")
    .update({
      status: "deleted",
      deleted_at: nowIso,
      last_error: null,
      last_error_at: null,
      health_paused_at: null,
    })
    .eq("id", mailbox.id)
    .eq("organization_id", organizationId);
  if (markErr) return { ok: false, status: 500, error: markErr.message };

  const cleanup = await detachMailbox(admin, mailbox.id);
  if (cleanup) return cleanup;
  return { ok: true, email: mailbox.email_address, googleDeleted, alreadyDeleted: false };
}

/** Takes a deleted inbox out of every campaign's pool (which frees it under the
 *  one-inbox-one-campaign rule) and drops its pin on enrollments that may still
 *  send. Its sends, and the replies it took, keep pointing at it. */
async function detachMailbox(
  admin: AdminClient,
  mailboxId: string,
): Promise<{ ok: false; status: 500; error: string } | null> {
  const { error: unlinkErr } = await admin
    .from("campaign_mailboxes")
    .delete()
    .eq("mailbox_id", mailboxId);
  if (unlinkErr) return { ok: false, status: 500, error: unlinkErr.message };

  const { error: unpinErr } = await admin
    .from("campaign_enrollments")
    .update({ native_mailbox_id: null })
    .eq("native_mailbox_id", mailboxId)
    .in("status", [...UNPIN_ENROLLMENT_STATUSES]);
  if (unpinErr) return { ok: false, status: 500, error: unpinErr.message };
  return null;
}
