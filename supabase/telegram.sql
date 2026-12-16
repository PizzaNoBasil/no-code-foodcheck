-- Apply once after schema.sql. No change to existing FoodCheck tables or policies.
begin;
create schema if not exists foodcheck_private;
revoke all on schema foodcheck_private from public,anon,authenticated;
create table if not exists foodcheck_private.tg_links(
 owner_id uuid primary key references auth.users(id) on delete cascade,
 ticket bytea unique, expires timestamptz, access_hash bytea unique
);
revoke all on foodcheck_private.tg_links from public,anon,authenticated;
alter table foodcheck_private.tg_links enable row level security;

create or replace function public.fc_tg_manage(action_name text) returns text
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); t text;
begin
 if u is null then raise exception 'Login required'; end if;
 if action_name='unlink' then
   delete from foodcheck_private.tg_links where owner_id=u;
   return 'off';
 end if;
 if action_name='create' then
   t:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
   insert into foodcheck_private.tg_links(owner_id,ticket,expires)
   values(u,sha256(convert_to(t,'UTF8')),clock_timestamp()+interval '5 minutes')
   on conflict(owner_id) do update set ticket=excluded.ticket,expires=excluded.expires
   where foodcheck_private.tg_links.access_hash is null;
   if found then return t; end if;
 elsif action_name<>'status' then raise exception 'Unknown operation';
 end if;
 return case when exists(select from foodcheck_private.tg_links where owner_id=u and access_hash is not null) then 'linked' else 'off' end;
end $$;

-- The bot generates a random 256-bit capability for one private chat.
create or replace function public.fc_tg_claim(invite text, secret text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
 if invite is null or secret is null or invite !~ '^[0-9a-f]{64}$' or secret !~ '^[0-9a-f]{64}$' then return false; end if;
 update foodcheck_private.tg_links set ticket=null, expires=null,access_hash=sha256(convert_to(secret,'UTF8'))
 where ticket=sha256(convert_to(invite,'UTF8')) and expires>clock_timestamp() and access_hash is null;
 return found;
end $$;

create or replace function public.fc_tg_read(secret text, operation text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid;
begin
 if secret is null or secret !~ '^[0-9a-f]{64}$' then return null; end if;
 select owner_id into u from foodcheck_private.tg_links where access_hash=sha256(convert_to(secret,'UTF8'));
 if u is null then return null; end if;
 if operation='unlink' then
   delete from foodcheck_private.tg_links where owner_id=u and access_hash=sha256(convert_to(secret,'UTF8'));
   return 'true'::jsonb;
 elsif operation='products' then
   return coalesce((select jsonb_agg(x order by x.saved_at desc,x.id) from
     (select id,name,nutrition,portion,saved_at from public.checks
      where user_id=u and saved and not is_test order by saved_at desc,id limit 15) x),'[]'::jsonb);
 elsif operation='settings' then
   return coalesce((select jsonb_build_object('selected',selected,'custom_terms',custom_terms) from public.user_settings where user_id=u),'{}'::jsonb);
 end if;
 return null;
end $$;
revoke all on function public.fc_tg_manage(text), public.fc_tg_claim(text,text),public.fc_tg_read(text,text) from public,anon,authenticated;
grant execute on function public.fc_tg_manage(text) to authenticated;
grant execute on function public.fc_tg_claim(text,text),public.fc_tg_read(text,text) to anon;
commit;
