create table if not exists public.support_replies (
  id bigint generated always as identity primary key,
  support_message_id bigint not null references public.support_messages(id) on delete cascade,
  telegram_chat_id text not null,
  telegram_user_id text not null,
  admin_message text not null check (char_length(admin_message) between 1 and 3500),
  delivery_status text not null check (delivery_status in ('sent', 'failed')),
  delivery_error text,
  created_at timestamptz not null default now()
);

create index if not exists support_replies_message_created_idx
  on public.support_replies (support_message_id, created_at);

alter table public.support_replies enable row level security;
revoke all on table public.support_replies from anon, authenticated;
grant select, insert, update, delete on table public.support_replies to service_role;
grant usage, select on sequence public.support_replies_id_seq to service_role;
