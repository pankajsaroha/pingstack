-- Optimize linked-contact conversations_view for tenant-scoped DISTINCT ON index usage,
-- provide a per-contact distinct active-conversation view to prevent 1,000-row raw message truncation,
-- and enforce PostgreSQL security_invoker + service_role-only grants across conversation views.
--
-- Column compatibility:
--   public.conversations_view preserves the exact 7 columns and types from
--   20260704030000_create_conversation_views.sql:
--     (id, tenant_id, contact_id, content, direction, status, created_at)
--
-- Index alignment:
--   Aligns directly with existing idx_messages_tenant_contact_created
--   ON public.messages(tenant_id, contact_id, created_at DESC).
--   No speculative indexes are added.
--
-- Security:
--   public.messages RLS (20260613090000_private_message_broadcasts.sql) restricts direct table
--   access to service_role only. Setting security_invoker = true and revoking PUBLIC/anon/authenticated
--   privileges ensures these views cannot bypass public.messages RLS through PostgREST.
--   All verified application callers use the server-side service-role client (db / dbAdmin).
--
-- Note: Unlinked messages (contact_id IS NULL) are excluded from these linked-contact views
-- and are fetched & merged via a dedicated tenant-scoped query in src/lib/server/chat.ts.

CREATE OR REPLACE VIEW public.conversations_view
WITH (security_invoker = true) AS
SELECT DISTINCT ON (tenant_id, contact_id)
  id,
  tenant_id,
  contact_id,
  content,
  direction,
  status,
  created_at
FROM public.messages
WHERE contact_id IS NOT NULL
ORDER BY tenant_id, contact_id, created_at DESC, id DESC;

-- Distinct contacts per tenant that have at least one inbound reply or direct 1:1 message
-- (excludes campaign-only outbound broadcasts until the recipient replies).
CREATE OR REPLACE VIEW public.active_conversation_contacts_view
WITH (security_invoker = true) AS
SELECT DISTINCT ON (tenant_id, contact_id)
  tenant_id,
  contact_id,
  created_at AS last_active_at
FROM public.messages
WHERE contact_id IS NOT NULL
  AND (direction = 'inbound' OR campaign_id IS NULL)
ORDER BY tenant_id, contact_id, created_at DESC;

-- Narrowly lock down existing public.unread_counts_view (same exposure on public.messages)
-- without altering its definition, columns, or grouping.
ALTER VIEW public.unread_counts_view SET (security_invoker = true);

-- Revoke default PostgREST privileges and grant read access exclusively to service_role.
REVOKE ALL ON public.conversations_view FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.active_conversation_contacts_view FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.unread_counts_view FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.conversations_view TO service_role;
GRANT SELECT ON public.active_conversation_contacts_view TO service_role;
GRANT SELECT ON public.unread_counts_view TO service_role;
