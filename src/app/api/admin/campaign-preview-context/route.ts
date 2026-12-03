// GET /api/admin/campaign-preview-context?campaignId=<id> OR ?clientId=<id>
//
// Owner/VA-only. Returns a REAL contact's resolved {{token}} map plus a display
// label, so the campaign builder preview can render the outgoing email against
// real data instead of sample values. `contacts` carries up to PREVIEW_CONTACTS
// of them (the first is the same one as contactLabel/tokens) so the flow
// editor's inbox preview can switch between real contacts. Falls back to any
// contact in the org when the campaign/client scope has none; returns
// { contactLabel: null, tokens: null, contacts: [] } (200, not an error) when the
// org has no contacts at all. Sender name is resolved from the campaign's mailbox
// pool (or the client's/org's mailboxes).

import { NextRequest, NextResponse } from "next/server";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { buildTokenMap, type TokenContact } from "@/lib/native/tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PREVIEW_CONTACTS = 5;

// The contact columns we need for the token map + label.
type ContactRow = TokenContact & {
  id: string;
  first_name: string | null;
  last_name: string | null;
  company_name: string | null;
  email: string | null;
};

// display_name || email prefix: matches the sender's senderName rule.
function nameFromMailbox(mb: { display_name: string | null; email_address: string } | null): string {
  if (!mb) return "";
  const display = mb.display_name?.trim();
  if (display) return display;
  return mb.email_address.split("@")[0];
}

export async function GET(req: NextRequest) {
  const supabase = await createServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (user.app_metadata?.role !== "owner" && user.app_metadata?.role !== "va") {
    return NextResponse.json({ error: "Owner or VA role required" }, { status: 403 });
  }
  const organizationId = user.app_metadata?.organization_id as string | undefined;

  const params = new URL(req.url).searchParams;
  const campaignId = params.get("campaignId");
  const clientId = params.get("clientId");
  if (!campaignId && !clientId) {
    return NextResponse.json({ error: "campaignId or clientId required" }, { status: 400 });
  }

  const admin = createAdminClient();
  const empty = { contactLabel: null, tokens: null, contacts: [] };
  if (!organizationId) return NextResponse.json(empty);

  const contactCols = "id, first_name, last_name, company_name, title, intro_line, email, phone, custom_fields";

  // Native campaigns attach contacts through campaign_enrollments (contacts.campaign_id
  // is not reliably set), so resolve the campaign's contacts via enrollments and also
  // learn the campaign's client_id for a sensible fallback scope.
  let enrolledIds: string[] = [];
  let campaignClientId: string | null = null;
  if (campaignId) {
    const [{ data: enr }, { data: camp }] = await Promise.all([
      admin.from("campaign_enrollments").select("contact_id").eq("campaign_id", campaignId).limit(200),
      admin.from("campaigns").select("client_id").eq("id", campaignId).maybeSingle(),
    ]);
    enrolledIds = ((enr ?? []) as { contact_id: string | null }[])
      .map((r) => r.contact_id)
      .filter((x): x is string => Boolean(x));
    campaignClientId = (camp as { client_id: string | null } | null)?.client_id ?? null;
  }
  const scopeClientId = clientId ?? campaignClientId;

  // Prefer contacts with a real first_name so the preview reads naturally. Take
  // them from the narrowest real scope that has any (enrolled in this campaign),
  // then the campaign's/selected client, then anywhere in the org.
  async function pickContacts(): Promise<ContactRow[]> {
    const base = () => admin.from("contacts").select(contactCols).eq("organization_id", organizationId);
    const scopes: (() => ReturnType<typeof base>)[] = [];
    if (enrolledIds.length > 0) scopes.push(() => base().in("id", enrolledIds));
    if (campaignId) scopes.push(() => base().eq("campaign_id", campaignId));
    if (scopeClientId) scopes.push(() => base().eq("client_id", scopeClientId));
    scopes.push(() => base()); // org-wide last resort

    for (const scope of scopes) {
      const named = ((await scope().not("first_name", "is", null).limit(PREVIEW_CONTACTS)).data ??
        []) as ContactRow[];
      if (named.length >= PREVIEW_CONTACTS) return named;
      const any = ((await scope().limit(PREVIEW_CONTACTS)).data ?? []) as ContactRow[];
      const seen = new Set(named.map((c) => c.id));
      const merged = [...named, ...any.filter((c) => !seen.has(c.id))].slice(0, PREVIEW_CONTACTS);
      if (merged.length > 0) return merged;
    }
    return [];
  }

  // Sender identity: the campaign's first pooled mailbox, else a mailbox for the
  // campaign's/selected client, else any org mailbox (active preferred). Its name
  // fills {{YourName}} and its OWN signature fills {{signature}} (migration 00133),
  // exactly as the send worker resolves them from the inbox that sends.
  type SenderRow = { display_name: string | null; email_address: string; status?: string; signature?: string | null };
  const none = { name: "", signature: null as string | null };
  async function pickSender(): Promise<{ name: string; signature: string | null }> {
    if (campaignId) {
      const { data: pool } = await admin
        .from("campaign_mailboxes")
        .select("mailbox_id")
        .eq("campaign_id", campaignId)
        .limit(1);
      const mailboxId = ((pool ?? []) as { mailbox_id: string }[])[0]?.mailbox_id;
      if (mailboxId) {
        const { data: mb } = await admin
          .from("native_mailboxes")
          .select("*")
          .eq("id", mailboxId)
          .maybeSingle();
        const row = mb as SenderRow | null;
        const name = nameFromMailbox(row);
        if (name) return { name, signature: row?.signature ?? null };
      }
    }

    // No pooled mailbox (or a bare client-scoped preview): fall back to a mailbox
    // for the campaign's/selected client, then any org mailbox.
    let query = admin
      .from("native_mailboxes")
      .select("*")
      .eq("organization_id", organizationId)
      .neq("status", "deleted");
    if (scopeClientId) query = query.eq("client_id", scopeClientId);
    const { data: mbs } = await query.limit(10);
    const rows = (mbs ?? []) as SenderRow[];
    if (rows.length === 0) return none;
    const pick = rows.find((r) => r.status === "active") ?? rows[0];
    return { name: nameFromMailbox(pick), signature: pick.signature ?? null };
  }

  const [rows, sender] = await Promise.all([pickContacts(), pickSender()]);
  if (rows.length === 0) return NextResponse.json(empty);

  // No sending inbox yet: show a visible stand-in rather than a blank, so the
  // preview never reads as if the sender's name is missing from the email (a real
  // send always has an inbox, so this never reaches a recipient).
  const senderName = sender.name || "[sender's name]";
  const contacts = rows.map((contact) => {
    const name = [contact.first_name, contact.last_name].filter(Boolean).join(" ");
    const label = name
      ? contact.company_name
        ? `${name} · ${contact.company_name}`
        : name
      : (contact.email ?? "Sample contact");
    return { label, tokens: buildTokenMap(contact, senderName, sender.signature) };
  });

  return NextResponse.json({ contactLabel: contacts[0].label, tokens: contacts[0].tokens, contacts });
}
