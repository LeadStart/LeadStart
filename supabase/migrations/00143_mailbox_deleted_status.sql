-- A deleted inbox keeps its send history (task #1201 from LeadStart App's
-- queue). Deleting an inbox deletes its Google Workspace user, which frees the
-- paid seat. Until now it also deleted the native_mailboxes row, and its
-- native_sends cascaded away with it, so a campaign's sent counts and the
-- client's report numbers fell to zero.
--
-- native_mailboxes.status gains 'deleted': the Google user is gone, the row
-- stays so its sends, health history and replies keep pointing at it. Nothing
-- sends from it, polls it or attaches it to a campaign
-- (src/lib/mailboxes/delete.ts).
-- native_mailboxes.deleted_at: when it was deleted.
--
-- Widens a check and adds a nullable column: no existing row changes.

SET search_path TO public;

ALTER TABLE native_mailboxes DROP CONSTRAINT IF EXISTS native_mailboxes_status_check;
ALTER TABLE native_mailboxes
  ADD CONSTRAINT native_mailboxes_status_check
  CHECK (status IN ('active', 'paused', 'error', 'deleted'));

ALTER TABLE native_mailboxes
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
