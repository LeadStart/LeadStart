// PATCH  /api/admin/mailboxes/[id]: pause/resume, adjust caps, edit the
//                                    identity (display name + signature) / client / ramp start.
// DELETE /api/admin/mailboxes/[id]: delete the mailbox's Google Workspace user
//                                    (frees the paid seat) and keep our row as
//                                    status 'deleted', with its send history
//                                    (src/lib/mailboxes/delete.ts).
// Owner only.

import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { ABSOLUTE_MAX_DAILY_CAP } from "@/lib/gmail/ramp";
import { normalizeTags } from "@/lib/mailboxes/tags";
import { deleteMailbox } from "@/lib/mailboxes/delete";
import type { NativeMailbox } from "@/types/app";

// The DELETE path makes a Google Directory round-trip, so give it headroom.
export const maxDuration = 30;

interface RouteParams {
  params: Promise<{ id: string }>;
}

async function requireOwner() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  if (user.app_metadata?.role !== "owner") {
    return { error: NextResponse.json({ error: "Owner role required" }, { status: 403 }) };
  }
  const organizationId = user.app_metadata?.organization_id as string | undefined;
  if (!organizationId) {
    return { error: NextResponse.json({ error: "No organization on user" }, { status: 400 }) };
  }
  return { organizationId };
}

interface PatchBody {
  status?: string;
  max_daily_cap?: number | null;
  daily_cap_override?: number | null;
  display_name?: string | null;
  // The inbox's own signature for {{signature}} (migration 00133).
  signature?: string | null;
  client_id?: string | null;
  ramp_started_at?: string;
  tags?: unknown;
}

// A signature is a few short lines; this bounds a paste accident, not real use.
const MAX_SIGNATURE_CHARS = 1000;

export async function PATCH(req: NextRequest, { params }: RouteParams) {
  const auth = await requireOwner();
  if (auth.error) return auth.error;
  const { organizationId } = auth;
  const { id } = await params;

  let body: PatchBody;
  try {
    body = (await req.json()) as PatchBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const update: Record<string, unknown> = {};
  if (body.status !== undefined) {
    if (!["active", "paused", "error"].includes(body.status)) {
      return NextResponse.json({ error: "Invalid status" }, { status: 400 });
    }
    update.status = body.status;
    // Clearing an error state also clears the stale message. Resuming also
    // clears the auto-pause marker so the mailbox no longer reads as
    // "paused by the health check".
    if (body.status === "active") {
      update.last_error = null;
      update.last_error_at = null;
      update.health_paused_at = null;
    }
  }
  if (body.max_daily_cap !== undefined && body.max_daily_cap !== null) {
    const cap = Math.floor(body.max_daily_cap);
    if (cap <= 0) return NextResponse.json({ error: "max_daily_cap must be positive" }, { status: 400 });
    // Clamp to the absolute per-inbox ceiling: an inbox can never send >20/day.
    update.max_daily_cap = Math.min(cap, ABSOLUTE_MAX_DAILY_CAP);
  }
  if (body.daily_cap_override !== undefined) {
    // The override bypasses the ramp but is still bounded by the hard ceiling.
    update.daily_cap_override =
      body.daily_cap_override === null
        ? null
        : Math.min(Math.max(0, Math.floor(body.daily_cap_override)), ABSOLUTE_MAX_DAILY_CAP);
  }
  if (body.display_name !== undefined) update.display_name = body.display_name?.trim() || null;
  if (body.signature !== undefined) {
    const sig = (body.signature ?? "").replace(/\r\n/g, "\n").trim();
    if (sig.length > MAX_SIGNATURE_CHARS) {
      return NextResponse.json({ error: `Signature is too long (max ${MAX_SIGNATURE_CHARS} characters)` }, { status: 400 });
    }
    update.signature = sig || null;
  }
  if (body.client_id !== undefined) update.client_id = body.client_id || null;
  if (body.ramp_started_at !== undefined) update.ramp_started_at = body.ramp_started_at;
  if (body.tags !== undefined) update.tags = normalizeTags(body.tags);

  if (Object.keys(update).length === 0) {
    return NextResponse.json({ error: "Nothing to update" }, { status: 400 });
  }

  const admin = createAdminClient();
  // A deleted inbox has no Google user left to send from: nothing about it changes.
  const { data, error } = await admin
    .from("native_mailboxes")
    .update(update)
    .eq("id", id)
    .eq("organization_id", organizationId)
    .neq("status", "deleted")
    .select("*")
    .maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });

  return NextResponse.json({ mailbox: data as NativeMailbox });
}

export async function DELETE(_req: NextRequest, { params }: RouteParams) {
  const auth = await requireOwner();
  if (auth.error) return auth.error;
  const { organizationId } = auth;
  const { id } = await params;

  const result = await deleteMailbox(createAdminClient(), organizationId, id);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ deleted: true, google_deleted: result.googleDeleted });
}
