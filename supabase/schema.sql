-- Haushalt-Kalender: Datenbank für Konten, Synchronisierung und geteilte Termine.
-- Einmal komplett im Supabase SQL-Editor ausführen. Lässt sich gefahrlos erneut ausführen.
--
-- Kein Zugriff direkt auf die Tabellen: Die App spricht nur über die Funktionen unten mit der Datenbank.
-- Jede Funktion prüft selbst, wer angemeldet ist (auth.uid()), und gibt nur dessen Daten heraus.

create table if not exists public.accounts (
  id uuid primary key references auth.users on delete cascade,
  handle text not null,
  name text not null default '',
  color text not null default '',
  created_at timestamptz not null default now()
);
create unique index if not exists accounts_handle on public.accounts (lower(handle));
-- Wann die PIN zuletzt geändert wurde: Andere Geräte fragen dann einmal nach der neuen PIN
alter table public.accounts add column if not exists pin_at timestamptz;

create table if not exists public.pin_attempts (
  id uuid primary key references public.accounts on delete cascade,
  fails int not null default 0,
  locked_until timestamptz
);

create table if not exists public.docs (
  id uuid primary key references public.accounts on delete cascade,
  data jsonb not null,
  rev bigint not null default 1,
  updated_at timestamptz not null default now()
);

create table if not exists public.shares (
  id uuid primary key,
  owner uuid not null references public.accounts on delete cascade,
  kind text not null check (kind in ('entry', 'series')),
  data jsonb not null,
  rev bigint not null default 1,
  deleted boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists public.share_members (
  share_id uuid not null references public.shares on delete cascade,
  user_id uuid not null references public.accounts on delete cascade,
  can_edit boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'left')),
  invited_at timestamptz not null default now(),
  responded_at timestamptz,
  primary key (share_id, user_id)
);
create index if not exists share_members_user on public.share_members (user_id);

alter table public.accounts enable row level security;
alter table public.pin_attempts enable row level security;
alter table public.docs enable row level security;
alter table public.shares enable row level security;
alter table public.share_members enable row level security;
revoke all on public.accounts, public.pin_attempts, public.docs, public.shares, public.share_members from anon, authenticated;

-- Regeln für die öffentliche ID (zum Teilen): automatisch „ABCD-2345“ oder frei gewählt,
-- 3 bis 32 Zeichen aus Buchstaben (ohne Umlaute), Zahlen, Punkt, Bindestrich und Unterstrich.
-- Angemeldet wird nicht mit ihr, sondern mit der privaten Anmelde-E-Mail (auth.users.email).
create or replace function public.handle_ok(h text) returns boolean language sql immutable set search_path = '' as $$
  select h is not null and h ~ '^[A-Za-z0-9._-]{3,32}$'
$$;

-- Die Anmelde-E-Mail eines Kontos; null, solange nur die Platzhalter-Adresse aus der Anfangszeit eingetragen ist
create or replace function public.login_of(e text) returns text language sql immutable set search_path = '' as $$
  select case when e is null or e like '%@users.example.com' then null else e end
$$;

create or replace function public.me() returns uuid language plpgsql stable set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  return auth.uid();
end $$;

/* ---------- Nur für die Server-Funktion „account“ (Anmelden, PIN-Sperre) ---------- */

create or replace function public.srv_create_account(p_id uuid, p_handle text, p_name text, p_color text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not handle_ok(p_handle) then return jsonb_build_object('error', 'invalid'); end if;
  insert into accounts (id, handle, name, color) values (p_id, p_handle, left(coalesce(p_name, ''), 40), left(coalesce(p_color, ''), 20));
  insert into pin_attempts (id) values (p_id);
  return jsonb_build_object('ok', true);
exception when unique_violation then
  return jsonb_build_object('error', 'taken');
end $$;

create or replace function public.srv_find(p_handle text) returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('id', a.id, 'handle', a.handle, 'locked_until', p.locked_until, 'pin_at', a.pin_at)
  from accounts a left join pin_attempts p on p.id = a.id
  where lower(a.handle) = lower(p_handle)
$$;

-- Anmelden mit der privaten E-Mail. Ältere Konten ohne eigene E-Mail (Platzhalter-Adresse) auch noch mit der öffentlichen ID,
-- bis sie eine E-Mail festgelegt haben.
create or replace function public.srv_find_login(p_login text) returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('id', a.id, 'handle', a.handle, 'pin_at', a.pin_at, 'login', public.login_of(u.email))
  from accounts a join auth.users u on u.id = a.id
  -- Anmelden nur noch mit der Anmelde-E-Mail; die öffentliche ID ist kein Anmeldename
  where lower(u.email) = lower(trim(p_login)) and public.login_of(u.email) is not null
  limit 1
$$;

create or replace function public.srv_find_id(p_id uuid) returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('id', a.id, 'handle', a.handle, 'locked_until', p.locked_until, 'pin_at', a.pin_at)
  from accounts a left join pin_attempts p on p.id = a.id
  where a.id = p_id
$$;

-- Fehlversuch zählen: nach 5 falschen PINs ist das Konto 15 Minuten gesperrt
create or replace function public.srv_fail(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare f int;
begin
  insert into pin_attempts (id) values (p_id) on conflict (id) do nothing;
  update pin_attempts set fails = fails + 1 where id = p_id returning fails into f;
  if f >= 5 then
    update pin_attempts set fails = 0, locked_until = now() + interval '15 minutes' where id = p_id;
    return jsonb_build_object('locked_until', now() + interval '15 minutes');
  end if;
  return jsonb_build_object('left', 5 - f);
end $$;

create or replace function public.srv_ok(p_id uuid) returns void
language sql security definer set search_path = public as $$
  update pin_attempts set fails = 0, locked_until = null where id = p_id
$$;

-- Versuch vorab zählen und sperren, in einem Schritt: So kommen auch viele gleichzeitige Anfragen nicht an der Sperre vorbei.
-- Ein richtiger Versuch setzt den Zähler danach mit srv_ok zurück.
create or replace function public.srv_try(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r pin_attempts;
begin
  insert into pin_attempts (id) values (p_id) on conflict (id) do nothing;
  select * into r from pin_attempts where id = p_id for update;
  if r.locked_until > now() then return jsonb_build_object('locked_until', r.locked_until); end if;
  if r.fails + 1 >= 5 then
    update pin_attempts set fails = 0, locked_until = now() + interval '15 minutes' where id = p_id;
    return jsonb_build_object('ok', true, 'last', true, 'until', now() + interval '15 minutes');
  end if;
  update pin_attempts set fails = r.fails + 1, locked_until = null where id = p_id;
  return jsonb_build_object('ok', true, 'last', false);
end $$;

-- Ein Versuch, der an einem Serverfehler scheiterte, zählt nicht
create or replace function public.srv_untry(p_id uuid, p_last boolean) returns void
language sql security definer set search_path = public as $$
  update pin_attempts set fails = case when p_last then 4 else greatest(fails - 1, 0) end,
    locked_until = case when p_last then null else locked_until end where id = p_id
$$;

-- Familien-Code: nach 10 falschen Versuchen ist das Anlegen von Konten 1 Stunde gesperrt
create table if not exists public.code_attempts (
  id int primary key default 1 check (id = 1),
  fails int not null default 0,
  locked_until timestamptz
);
alter table public.code_attempts enable row level security;
revoke all on public.code_attempts from anon, authenticated;

create or replace function public.srv_code_try() returns jsonb
language plpgsql security definer set search_path = public as $$
declare r code_attempts;
begin
  insert into code_attempts (id) values (1) on conflict (id) do nothing;
  select * into r from code_attempts where id = 1 for update;
  if r.locked_until > now() then return jsonb_build_object('locked_until', r.locked_until); end if;
  if r.fails + 1 >= 10 then
    update code_attempts set fails = 0, locked_until = now() + interval '1 hour' where id = 1;
  else
    update code_attempts set fails = r.fails + 1, locked_until = null where id = 1;
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.srv_code_ok() returns void
language sql security definer set search_path = public as $$
  update code_attempts set fails = 0, locked_until = null where id = 1
$$;

create or replace function public.srv_pin_changed(p_id uuid) returns timestamptz
language sql security definer set search_path = public as $$
  update accounts set pin_at = now() where id = p_id returning pin_at
$$;

revoke execute on function public.srv_create_account(uuid, text, text, text), public.srv_find(text), public.srv_find_id(uuid), public.srv_fail(uuid), public.srv_ok(uuid), public.srv_pin_changed(uuid), public.srv_try(uuid), public.srv_untry(uuid, boolean), public.srv_code_try(), public.srv_code_ok(), public.srv_find_login(text) from public, anon, authenticated;
grant execute on function public.srv_create_account(uuid, text, text, text), public.srv_find(text), public.srv_find_id(uuid), public.srv_fail(uuid), public.srv_ok(uuid), public.srv_pin_changed(uuid), public.srv_try(uuid), public.srv_untry(uuid, boolean), public.srv_code_try(), public.srv_code_ok(), public.srv_find_login(text) to service_role;

/* ---------- Eigenes Konto und eigene Daten ---------- */

create or replace function public.my_account() returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('id', a.id, 'handle', a.handle, 'name', a.name, 'color', a.color, 'login', public.login_of(u.email))
  from accounts a join auth.users u on u.id = a.id where a.id = me()
$$;

create or replace function public.set_account(p_name text, p_color text) returns void
language sql security definer set search_path = public as $$
  update accounts set name = left(coalesce(p_name, ''), 40), color = left(coalesce(p_color, ''), 20) where id = me()
$$;

create or replace function public.set_handle(p_handle text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not handle_ok(p_handle) then return jsonb_build_object('error', 'invalid'); end if;
  update accounts set handle = p_handle where id = me();
  return jsonb_build_object('ok', true, 'handle', p_handle);
exception when unique_violation then
  return jsonb_build_object('error', 'taken');
end $$;

create or replace function public.get_doc() returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('data', data, 'rev', rev) from docs where id = me()
$$;

-- Bei jedem Abgleich: Fassung der Daten, aktuelle öffentliche ID, Anmelde-E-Mail und wann die PIN zuletzt geändert wurde
create or replace function public.sync_state() returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('rev', coalesce((select rev from docs where id = a.id), 0), 'handle', a.handle, 'pin_at', a.pin_at, 'login', public.login_of(u.email))
  from accounts a join auth.users u on u.id = a.id where a.id = me()
$$;

-- Speichert nur, wenn niemand inzwischen eine neuere Fassung gespeichert hat (p_rev = zuletzt gelesene Fassung)
create or replace function public.put_doc(p_data jsonb, p_rev bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cur bigint; uid uuid := me();
begin
  select rev into cur from docs where id = uid for update;
  if cur is null then
    if p_rev <> 0 then return jsonb_build_object('conflict', true, 'rev', 0); end if;
    insert into docs (id, data, rev) values (uid, p_data, 1);
    return jsonb_build_object('rev', 1);
  end if;
  if cur <> p_rev then return jsonb_build_object('conflict', true, 'rev', cur); end if;
  update docs set data = p_data, rev = cur + 1, updated_at = now() where id = uid;
  return jsonb_build_object('rev', cur + 1);
end $$;

/* ---------- Geteilte Termine ---------- */

create or replace function public.create_share(p_id uuid, p_kind text, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if jsonb_typeof(p_data) <> 'object' or pg_column_size(p_data) > 16000 then return jsonb_build_object('error', 'big'); end if;
  insert into shares (id, owner, kind, data) values (p_id, me(), p_kind, p_data);
  return jsonb_build_object('rev', 1);
exception when unique_violation then
  if exists (select 1 from shares where id = p_id and owner = me()) then
    return jsonb_build_object('rev', (select rev from shares where id = p_id));
  end if;
  return jsonb_build_object('error', 'exists');
end $$;

-- Ändern darf die einladende Person und wer angenommen hat und „Darf ändern“ bekommen hat
create or replace function public.update_share(p_id uuid, p_data jsonb, p_rev bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s shares; uid uuid := me();
begin
  select * into s from shares where id = p_id for update;
  if s.id is null or s.deleted then return jsonb_build_object('error', 'gone'); end if;
  if s.owner <> uid and not exists (select 1 from share_members where share_id = p_id and user_id = uid and status = 'accepted' and can_edit) then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if s.rev <> p_rev then return jsonb_build_object('conflict', true, 'rev', s.rev, 'data', s.data); end if;
  if jsonb_typeof(p_data) <> 'object' or pg_column_size(p_data) > 16000 then return jsonb_build_object('error', 'big'); end if;
  update shares set data = p_data, rev = s.rev + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('rev', s.rev + 1);
end $$;

create or replace function public.delete_share(p_id uuid) returns void
language sql security definer set search_path = public as $$
  update shares set deleted = true, data = '{}'::jsonb, rev = rev + 1, updated_at = now() where id = p_id and owner = me()
$$;

-- Konto zu einer eingetippten öffentlichen ID: erst genau, sonst ohne Bindestriche und Leerzeichen, wenn das eindeutig ist
create or replace function public.account_by_handle(p_handle text) returns uuid
language plpgsql stable security definer set search_path = public as $$
declare r uuid; k text := regexp_replace(lower(coalesce(p_handle, '')), '[[:space:]-]', '', 'g');
begin
  select id into r from accounts where lower(handle) = lower(trim(p_handle));
  if r is not null or length(k) < 3 then return r; end if;
  select case when count(*) = 1 then min(id::text)::uuid end into r from accounts where regexp_replace(lower(handle), '-', '', 'g') = k;
  return r;
end $$;
revoke execute on function public.account_by_handle(text) from public, anon, authenticated;

-- Gemeinsamer Kern fürs Einladen (eingetippte ID und Freunde). Gibt nur den Namen der eingeladenen Person zurück.
create or replace function public.invite_core(p_share uuid, p_user uuid, p_can_edit boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a accounts; uid uuid := me();
begin
  if not exists (select 1 from shares where id = p_share and owner = uid and not deleted) then return jsonb_build_object('error', 'forbidden'); end if;
  select * into a from accounts where id = p_user;
  if a.id is null then return jsonb_build_object('error', 'not_found'); end if;
  if a.id = uid then return jsonb_build_object('error', 'self'); end if;
  -- Wer mich gesperrt hat, ist für mich nicht zu finden; wen ich gesperrt habe, lade ich nicht aus Versehen ein
  if exists (select 1 from blocks where blocker = a.id and blocked = uid) then return jsonb_build_object('error', 'not_found'); end if;
  if exists (select 1 from blocks where blocker = uid and blocked = a.id) then return jsonb_build_object('error', 'blocked', 'name', a.name, 'handle', a.handle); end if;
  insert into share_members (share_id, user_id, can_edit) values (p_share, a.id, coalesce(p_can_edit, false))
  -- Wer schon eingeladen ist oder angenommen hat, behält seine Rechte; die ändert set_member
  on conflict (share_id, user_id) do update set can_edit = case when share_members.status in ('declined', 'left') then excluded.can_edit else share_members.can_edit end,
    status = case when share_members.status in ('declined', 'left') then 'pending' else share_members.status end,
    invited_at = case when share_members.status in ('declined', 'left') then now() else share_members.invited_at end,
    responded_at = case when share_members.status in ('declined', 'left') then null else share_members.responded_at end;
  return jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name);
end $$;
revoke execute on function public.invite_core(uuid, uuid, boolean) from public, anon, authenticated;

-- Einladen über eine eingetippte öffentliche ID (zählt als Suche, siehe lookup_tick)
create or replace function public.invite(p_share uuid, p_handle text, p_can_edit boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from shares where id = p_share and owner = me() and not deleted) then return jsonb_build_object('error', 'forbidden'); end if;
  if not public.lookup_tick() then return jsonb_build_object('error', 'rate'); end if;
  return public.invite_core(p_share, public.account_by_handle(p_handle), p_can_edit);
end $$;

create or replace function public.set_member(p_share uuid, p_user uuid, p_can_edit boolean) returns void
language sql security definer set search_path = public as $$
  update share_members m set can_edit = p_can_edit
  where m.share_id = p_share and m.user_id = p_user and exists (select 1 from shares s where s.id = p_share and s.owner = me())
$$;

create or replace function public.remove_member(p_share uuid, p_user uuid) returns void
language sql security definer set search_path = public as $$
  delete from share_members m
  where m.share_id = p_share and m.user_id = p_user and exists (select 1 from shares s where s.id = p_share and s.owner = me())
$$;

-- Annehmen (true), Ablehnen (false) oder eine Antwort zurücknehmen (null = wieder offen)
create or replace function public.respond(p_share uuid, p_accept boolean) returns void
language sql security definer set search_path = public as $$
  update share_members set
    status = case when p_accept is null then 'pending' when p_accept then 'accepted' else 'declined' end,
    responded_at = case when p_accept is null then null else now() end
  where share_id = p_share and user_id = me()
$$;

create or replace function public.leave_share(p_share uuid) returns void
language sql security definer set search_path = public as $$
  update share_members set status = 'left', responded_at = now() where share_id = p_share and user_id = me() and status = 'accepted'
$$;

-- Alles, was dieses Konto zu geteilten Terminen wissen muss, in einem Aufruf
create or replace function public.sync_shares() returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object(
    'owned', coalesce((select jsonb_agg(jsonb_build_object(
        'id', s.id, 'kind', s.kind, 'rev', s.rev, 'deleted', s.deleted, 'data', s.data,
        'members', coalesce((select jsonb_agg(jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name, 'status', m.status, 'can_edit', m.can_edit, 'responded_at', m.responded_at) order by m.invited_at)
          from share_members m join accounts a on a.id = m.user_id where m.share_id = s.id), '[]'::jsonb)))
      from shares s where s.owner = me()), '[]'::jsonb),
    'member', coalesce((select jsonb_agg(jsonb_build_object(
        'id', s.id, 'kind', s.kind, 'rev', s.rev, 'deleted', s.deleted, 'data', case when m.status in ('pending', 'accepted') then s.data else '{}'::jsonb end,
        'owner_name', o.name, 'owner_handle', o.handle, 'status', m.status, 'can_edit', m.can_edit, 'invited_at', m.invited_at))
      from share_members m join shares s on s.id = m.share_id join accounts o on o.id = s.owner where m.user_id = me()), '[]'::jsonb)
  )
$$;

revoke execute on function public.my_account(), public.set_account(text, text), public.set_handle(text), public.get_doc(), public.sync_state(), public.put_doc(jsonb, bigint),
  public.create_share(uuid, text, jsonb), public.update_share(uuid, jsonb, bigint), public.delete_share(uuid), public.invite(uuid, text, boolean),
  public.set_member(uuid, uuid, boolean), public.remove_member(uuid, uuid), public.respond(uuid, boolean), public.leave_share(uuid), public.sync_shares() from public, anon;
grant execute on function public.my_account(), public.set_account(text, text), public.set_handle(text), public.get_doc(), public.sync_state(), public.put_doc(jsonb, bigint),
  public.create_share(uuid, text, jsonb), public.update_share(uuid, jsonb, bigint), public.delete_share(uuid), public.invite(uuid, text, boolean),
  public.set_member(uuid, uuid, boolean), public.remove_member(uuid, uuid), public.respond(uuid, boolean), public.leave_share(uuid), public.sync_shares() to authenticated;

/* ---------- Freunde: Adressbuch der öffentlichen IDs ----------
   Die Liste selbst liegt verschlüsselt im eigenen Dokument (wie die Vorlagen). Der Server prüft nur IDs und
   liefert Name und Farbe, wie es eine Einladung auch tut. Wer eingetragen wird, erfährt davon nichts. */

-- Sperren: Wer jemanden sperrt, ist für ihn nicht mehr zu finden und nicht mehr einzuladen
create table if not exists public.blocks (
  blocker uuid not null references public.accounts (id) on delete cascade,
  blocked uuid not null references public.accounts (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker, blocked)
);
alter table public.blocks enable row level security;
revoke all on public.blocks from anon, authenticated;

-- Bremse gegen das Durchprobieren von IDs: höchstens 30 Suchen pro Stunde und Konto
create table if not exists public.lookup_attempts (
  id uuid primary key references public.accounts (id) on delete cascade,
  since timestamptz not null default now(),
  n int not null default 0
);
alter table public.lookup_attempts enable row level security;
revoke all on public.lookup_attempts from anon, authenticated;

create or replace function public.lookup_tick() returns boolean
language plpgsql security definer set search_path = public as $$
declare c int;
begin
  insert into lookup_attempts (id, since, n) values (me(), now(), 1)
  on conflict (id) do update set
    n = case when lookup_attempts.since < now() - interval '1 hour' then 1 else lookup_attempts.n + 1 end,
    since = case when lookup_attempts.since < now() - interval '1 hour' then now() else lookup_attempts.since end
  returning n into c;
  return c <= 30;
end $$;
revoke execute on function public.lookup_tick() from public, anon, authenticated;

create or replace function public.find_person(p_handle text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a accounts; uid uuid := me();
begin
  if not public.lookup_tick() then return jsonb_build_object('error', 'rate'); end if;
  select * into a from accounts where id = public.account_by_handle(p_handle);
  if a.id is null or exists (select 1 from blocks where blocker = a.id and blocked = uid) then return jsonb_build_object('error', 'not_found'); end if;
  if a.id = uid then return jsonb_build_object('error', 'self'); end if;
  return jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name, 'color', a.color);
end $$;

-- Aktuelle ID, Name und Farbe der eigenen Freunde (folgt einer geänderten öffentlichen ID)
create or replace function public.people_info(p_ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform me();
  if coalesce(array_length(p_ids, 1), 0) > 300 then return '[]'::jsonb; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name, 'color', a.color))
    from accounts a where a.id = any(p_ids) and not exists (select 1 from blocks b where b.blocker = a.id and b.blocked = me())), '[]'::jsonb);
end $$;

-- Einladen über das Konto statt über die ID: klappt auch, wenn die Person ihre öffentliche ID geändert hat
create or replace function public.invite_user(p_share uuid, p_user uuid, p_can_edit boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  return public.invite_core(p_share, p_user, p_can_edit);
end $$;

-- Jemanden sperren: Ich verlasse seine geteilten Termine, er verschwindet aus meinen
create or replace function public.block_user(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if p_user is null or p_user = uid or not exists (select 1 from accounts where id = p_user) then return jsonb_build_object('error', 'not_found'); end if;
  insert into blocks (blocker, blocked) values (uid, p_user) on conflict do nothing;
  update share_members set status = case when status = 'accepted' then 'left' else 'declined' end, responded_at = now()
  where user_id = uid and status in ('pending', 'accepted') and share_id in (select id from shares where owner = p_user);
  delete from share_members where user_id = p_user and share_id in (select id from shares where owner = uid);
  return jsonb_build_object('ok', true);
end $$;

-- Den Besitzer eines Termins sperren, zu dem ich eingeladen bin (ohne seine Nutzer-ID zu kennen)
create or replace function public.block_share_owner(p_share uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare o uuid;
begin
  select s.owner into o from shares s join share_members m on m.share_id = s.id where s.id = p_share and m.user_id = me();
  return public.block_user(o);
end $$;

create or replace function public.unblock_user(p_user uuid) returns void
language sql security definer set search_path = public as $$
  delete from blocks where blocker = me() and blocked = p_user
$$;

create or replace function public.my_blocks() returns jsonb
language sql security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name) order by b.created_at desc), '[]'::jsonb)
  from blocks b join accounts a on a.id = b.blocked where b.blocker = me()
$$;

revoke execute on function public.find_person(text), public.people_info(uuid[]), public.invite_user(uuid, uuid, boolean),
  public.block_user(uuid), public.block_share_owner(uuid), public.unblock_user(uuid), public.my_blocks() from public, anon;
grant execute on function public.find_person(text), public.people_info(uuid[]), public.invite_user(uuid, uuid, boolean),
  public.block_user(uuid), public.block_share_owner(uuid), public.unblock_user(uuid), public.my_blocks() to authenticated;

/* ---------- Fotos und Sprachmemos: privater Speicher, jedes Konto nur im eigenen Ordner ---------- */

insert into storage.buckets (id, name, public, file_size_limit) values ('media', 'media', false, 26214400)
on conflict (id) do nothing;

drop policy if exists "media own select" on storage.objects;
drop policy if exists "media own insert" on storage.objects;
drop policy if exists "media own update" on storage.objects;
drop policy if exists "media own delete" on storage.objects;
create policy "media own select" on storage.objects for select to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "media own insert" on storage.objects for insert to authenticated with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "media own update" on storage.objects for update to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "media own delete" on storage.objects for delete to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
