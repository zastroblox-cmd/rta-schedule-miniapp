-- Encrypted, owner-retrievable representative credentials.
-- Plaintext passwords are never stored in Postgres; ciphertext is AES-256-GCM
-- encrypted by the backend with a 32-byte key held only in Render environment secrets.

create table if not exists public.representative_password_vault (
  group_id bigint primary key references public.student_groups(id) on delete cascade,
  password_ciphertext text not null,
  password_iv text not null,
  password_auth_tag text not null,
  updated_at timestamptz not null default now(),
  constraint representative_password_vault_ciphertext_check check (length(password_ciphertext) between 16 and 512),
  constraint representative_password_vault_iv_check check (password_iv ~ '^[A-Za-z0-9+/]{16}={0,2}$'),
  constraint representative_password_vault_auth_tag_check check (password_auth_tag ~ '^[A-Za-z0-9+/]{22}==$')
);

alter table public.representative_password_vault enable row level security;
revoke all on table public.representative_password_vault from public, anon, authenticated;
grant all on table public.representative_password_vault to service_role;

create or replace function public.representative_password_vault_list(p_secret text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare
  v_hash text;
begin
  v_hash := encode(digest(convert_to(coalesce(p_secret, ''), 'UTF8'), 'sha256'), 'hex');
  if v_hash <> 'dc2141d60bc16df6642a84e703fe103c5db0d8ca7ce1cc0b57a1f92e0b03e5aa' then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', g.id,
      'group_code', g.group_code,
      'display_name', g.display_name,
      'enabled', coalesce(a.enabled, true),
      'ciphertext', v.password_ciphertext,
      'iv', v.password_iv,
      'auth_tag', v.password_auth_tag,
      'updated_at', v.updated_at
    ) order by g.display_name)
    from public.student_groups g
    join public.representative_password_vault v on v.group_id = g.id
    left join public.representative_group_access a on a.group_id = g.id
  ), '[]'::jsonb);
end;
$function$;

create or replace function public.representative_access_set_encrypted(
  p_secret text,
  p_group_id bigint,
  p_password_hash text,
  p_enabled boolean,
  p_ciphertext text,
  p_iv text,
  p_auth_tag text
)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare
  v_hash text;
  v_code text;
  v_row public.representative_group_access%rowtype;
begin
  v_hash := encode(digest(convert_to(coalesce(p_secret, ''), 'UTF8'), 'sha256'), 'hex');
  if v_hash <> 'dc2141d60bc16df6642a84e703fe103c5db0d8ca7ce1cc0b57a1f92e0b03e5aa' then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_group_id is null or p_group_id < 1 or p_enabled is null or p_password_hash is null
     or p_password_hash !~ '^scrypt\$[a-fA-F0-9]{32}\$[a-fA-F0-9]{128}$'
     or p_ciphertext is null or length(p_ciphertext) not between 16 and 512
     or p_iv is null or p_auth_tag is null
     or p_iv !~ '^[A-Za-z0-9+/]{16}={0,2}$'
     or p_auth_tag !~ '^[A-Za-z0-9+/]{22}==$' then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  select group_code into v_code from public.student_groups where id = p_group_id;
  if v_code is null then raise exception 'unknown_group' using errcode = '22023'; end if;

  insert into public.representative_group_access(group_id, password_hash, enabled, updated_at)
    values(p_group_id, p_password_hash, p_enabled, now())
  on conflict (group_id) do update set
    password_hash = excluded.password_hash,
    enabled = excluded.enabled,
    updated_at = now()
  returning * into v_row;

  insert into public.representative_password_vault(group_id, password_ciphertext, password_iv, password_auth_tag, updated_at)
    values(p_group_id, p_ciphertext, p_iv, p_auth_tag, now())
  on conflict (group_id) do update set
    password_ciphertext = excluded.password_ciphertext,
    password_iv = excluded.password_iv,
    password_auth_tag = excluded.password_auth_tag,
    updated_at = now();

  return jsonb_build_object('group_code', v_code, 'enabled', v_row.enabled, 'password_configured', true, 'updated_at', v_row.updated_at);
end;
$function$;

create or replace function public.representative_access_rotate_all_encrypted(p_secret text, p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare
  v_hash text;
  v_item jsonb;
  v_group_id bigint;
  v_count integer;
  v_group_count integer;
begin
  v_hash := encode(digest(convert_to(coalesce(p_secret, ''), 'UTF8'), 'sha256'), 'hex');
  if v_hash <> 'dc2141d60bc16df6642a84e703fe103c5db0d8ca7ce1cc0b57a1f92e0b03e5aa' then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if jsonb_typeof(p_items) <> 'array' then raise exception 'invalid_items' using errcode = '22023'; end if;
  select count(*) into v_count from jsonb_array_elements(p_items);
  select count(*) into v_group_count from public.student_groups;
  if v_count < 1 or v_count <> v_group_count then
    raise exception 'group_count_mismatch' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) as e(item)
    where jsonb_typeof(item) <> 'object'
      or coalesce(item->>'group_id', '') !~ '^[0-9]{1,18}$'
      or coalesce(item->>'password_hash', '') !~ '^scrypt\$[a-fA-F0-9]{32}\$[a-fA-F0-9]{128}$'
      or length(coalesce(item->>'ciphertext', '')) not between 16 and 512
      or coalesce(item->>'iv', '') !~ '^[A-Za-z0-9+/]{16}={0,2}$'
      or coalesce(item->>'auth_tag', '') !~ '^[A-Za-z0-9+/]{22}==$'
  ) then raise exception 'invalid_item' using errcode = '22023'; end if;
  if (select count(distinct (item->>'group_id')) from jsonb_array_elements(p_items) as e(item)) <> v_count then
    raise exception 'duplicate_group' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) as e(item)
    left join public.student_groups g on g.id = (item->>'group_id')::bigint
    where g.id is null
  ) then raise exception 'unknown_group' using errcode = '22023'; end if;

  -- All validation completes before writes. The function call is atomic.
  for v_item in select item from jsonb_array_elements(p_items) as e(item)
  loop
    v_group_id := (v_item->>'group_id')::bigint;
    insert into public.representative_group_access(group_id, password_hash, enabled, updated_at)
      values(v_group_id, v_item->>'password_hash', true, now())
    on conflict (group_id) do update set
      password_hash = excluded.password_hash,
      updated_at = now();

    insert into public.representative_password_vault(group_id, password_ciphertext, password_iv, password_auth_tag, updated_at)
      values(v_group_id, v_item->>'ciphertext', v_item->>'iv', v_item->>'auth_tag', now())
    on conflict (group_id) do update set
      password_ciphertext = excluded.password_ciphertext,
      password_iv = excluded.password_iv,
      password_auth_tag = excluded.password_auth_tag,
      updated_at = now();
  end loop;
  return jsonb_build_object('ok', true, 'count', v_count);
end;
$function$;

revoke all on function public.representative_password_vault_list(text) from public, anon, authenticated;
revoke all on function public.representative_access_set_encrypted(text, bigint, text, boolean, text, text, text) from public, anon, authenticated;
revoke all on function public.representative_access_rotate_all_encrypted(text, jsonb) from public, anon, authenticated;
grant execute on function public.representative_password_vault_list(text) to service_role;
grant execute on function public.representative_access_set_encrypted(text, bigint, text, boolean, text, text, text) to service_role;
grant execute on function public.representative_access_rotate_all_encrypted(text, jsonb) to service_role;
