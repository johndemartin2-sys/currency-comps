-- 24-hour email-link trial (approved by John 2026-11-30 plan, 2026-12-03 go)
-- Additive, except is_paid_member(), which widens to "active subscription OR running trial".
-- Rollback is at the bottom of this file.

-- ---------------------------------------------------------------- tables
create table if not exists public.trial_codes (
  code                text primary key,
  hours               integer not null check (hours between 1 and 720),
  max_per_email       integer not null default 1,
  max_per_device      integer not null default 1,
  enforce_fingerprint boolean not null default true,
  annual_offer_on     boolean not null default false,
  active              boolean not null default true,
  expires_at          timestamptz,
  note                text,
  created_at          timestamptz not null default now()
);

create table if not exists public.trial_redemptions (
  id          bigint generated always as identity primary key,
  user_id     uuid not null,
  email       text not null,
  email_norm  text not null,
  first_name  text,
  last_name   text,
  code        text not null references public.trial_codes(code),
  device_id   text,
  fp_a        text,
  fp_b        text,
  ip          text,
  country     text,
  user_agent  text,
  started_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);
create index if not exists trial_redemptions_user_idx   on public.trial_redemptions (user_id, expires_at);
create index if not exists trial_redemptions_email_idx  on public.trial_redemptions (email_norm);
create index if not exists trial_redemptions_device_idx on public.trial_redemptions (device_id);
create index if not exists trial_redemptions_fpa_idx    on public.trial_redemptions (fp_a);
create index if not exists trial_redemptions_fpb_idx    on public.trial_redemptions (fp_b);

create table if not exists public.trial_blocked_domains (
  domain text primary key
);

alter table public.trial_codes           enable row level security;
alter table public.trial_redemptions     enable row level security;
alter table public.trial_blocked_domains enable row level security;

revoke all on public.trial_codes, public.trial_redemptions, public.trial_blocked_domains from anon, authenticated;
grant select on public.trial_redemptions to authenticated;

drop policy if exists "read own trial" on public.trial_redemptions;
create policy "read own trial" on public.trial_redemptions
  for select to authenticated using (user_id = auth.uid());

-- ---------------------------------------------------------------- seed
insert into public.trial_codes (code, hours, max_per_email, max_per_device, note)
values ('vid1', 24, 1, 1, '24-hour email-link trial')
on conflict (code) do nothing;

insert into public.trial_blocked_domains (domain) values
  ('mailinator.com'),('guerrillamail.com'),('guerrillamail.net'),('sharklasers.com'),('grr.la'),
  ('10minutemail.com'),('10minutemail.net'),('tempmail.com'),('temp-mail.org'),('tempmail.net'),
  ('throwawaymail.com'),('yopmail.com'),('yopmail.net'),('getnada.com'),('nada.email'),
  ('trashmail.com'),('maildrop.cc'),('dispostable.com'),('fakeinbox.com'),('mailnesia.com'),
  ('mintemail.com'),('mohmal.com'),('emailondeck.com'),('tempinbox.com'),('moakt.com')
on conflict (domain) do nothing;

-- ---------------------------------------------------------------- helpers
-- Gmail dots and "+tag" variants collapse to one address; "+tag" is stripped everywhere.
create or replace function public.cc_normalize_email(p_email text)
returns text
language sql
immutable
set search_path to 'public'
as $function$
  select case
    when p_email is null or position('@' in p_email) = 0 then lower(btrim(coalesce(p_email, '')))
    else (
      select (case when d = 'gmail.com'
                   then replace(split_part(l, '+', 1), '.', '')
                   else split_part(l, '+', 1) end) || '@' || d
      from (
        select split_part(e, '@', 1) as l,
               case when split_part(e, '@', 2) = 'googlemail.com' then 'gmail.com'
                    else split_part(e, '@', 2) end as d
        from (select lower(btrim(p_email)) as e) x
      ) y
    )
  end;
$function$;

create or replace function public.cc_email_domain_blocked(p_email text)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select exists (
    select 1
    from public.trial_blocked_domains b
    where split_part(lower(btrim(coalesce(p_email, ''))), '@', 2) = b.domain
       or split_part(lower(btrim(coalesce(p_email, ''))), '@', 2) like '%.' || b.domain
  );
$function$;

-- Called from the email box before a link is sent. Says only whether the address is acceptable.
create or replace function public.trial_email_check(p_email text)
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $function$
  select case
    when coalesce(btrim(p_email), '') !~ '^[^@\s]+@[^@\s]+\.[^@\s]{2,}$'
      then jsonb_build_object('ok', false, 'reason', 'bad_email')
    when public.cc_email_domain_blocked(p_email)
      then jsonb_build_object('ok', false, 'reason', 'blocked_domain')
    else jsonb_build_object('ok', true)
  end;
$function$;

create or replace function public.has_active_trial()
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select exists (
    select 1 from public.trial_redemptions r
    where r.user_id = auth.uid() and r.expires_at > now()
  );
$function$;

-- ---------------------------------------------------------------- the one live edit
create or replace function public.is_paid_member()
returns boolean
language sql
stable security definer
set search_path to 'public'
as $function$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and subscription_status = 'active'
  )
  or exists (
    select 1 from public.trial_redemptions r
    where r.user_id = auth.uid() and r.expires_at > now()
  );
$function$;

-- ---------------------------------------------------------------- redeem
-- Runs when the person taps "Start my 24 hours".
create or replace function public.redeem_trial(
  p_code      text,
  p_device_id text,
  p_fp_a      text,
  p_fp_b      text,
  p_first     text default null,
  p_last      text default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_uid     uuid := auth.uid();
  v_email   text;
  v_meta    jsonb;
  v_norm    text;
  v_code    public.trial_codes%rowtype;
  v_mine    public.trial_redemptions%rowtype;
  v_amr     jsonb;
  v_headers json;
  v_ip      text;
  v_country text;
  v_ua      text;
  v_expires timestamptz;
  v_first   text;
  v_last    text;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'reason', 'not_signed_in');
  end if;

  -- Paying members never burn a trial.
  if exists (select 1 from public.profiles where id = v_uid and subscription_status = 'active') then
    return jsonb_build_object('ok', true, 'state', 'paid');
  end if;

  -- Already redeemed on this account: report it, never extend it.
  select * into v_mine from public.trial_redemptions
   where user_id = v_uid order by started_at desc limit 1;
  if found then
    if v_mine.expires_at > now() then
      return jsonb_build_object('ok', true, 'state', 'trial', 'expires_at', v_mine.expires_at);
    end if;
    return jsonb_build_object('ok', false, 'reason', 'used', 'expires_at', v_mine.expires_at);
  end if;

  -- The email must have been proven by a link sent to it, not typed with a password.
  v_amr := coalesce(auth.jwt() -> 'amr', '[]'::jsonb);
  if jsonb_typeof(v_amr) = 'array' and jsonb_array_length(v_amr) > 0
     and not exists (
       select 1 from jsonb_array_elements(v_amr) a
       where coalesce(a ->> 'method', '') <> 'password'
     ) then
    return jsonb_build_object('ok', false, 'reason', 'verify_email');
  end if;

  select u.email, u.raw_user_meta_data into v_email, v_meta from auth.users u where u.id = v_uid;
  if v_email is null or v_email = '' then
    return jsonb_build_object('ok', false, 'reason', 'no_email');
  end if;
  v_norm := public.cc_normalize_email(v_email);

  if public.cc_email_domain_blocked(v_email) then
    return jsonb_build_object('ok', false, 'reason', 'blocked_domain');
  end if;

  select * into v_code from public.trial_codes
   where code = lower(btrim(coalesce(p_code, '')))
     and active and (expires_at is null or expires_at > now());
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'bad_code');
  end if;

  if coalesce(length(p_device_id), 0) < 16 or coalesce(length(p_fp_a), 0) < 16 or coalesce(length(p_fp_b), 0) < 16 then
    return jsonb_build_object('ok', false, 'reason', 'no_device');
  end if;

  -- One redemption at a time, so two taps can never both pass the counts below.
  perform pg_advisory_xact_lock(72700124);

  if (select count(*) from public.trial_redemptions where email_norm = v_norm) >= v_code.max_per_email then
    return jsonb_build_object('ok', false, 'reason', 'used_email');
  end if;

  if (select count(*) from public.trial_redemptions where device_id = p_device_id) >= v_code.max_per_device then
    return jsonb_build_object('ok', false, 'reason', 'used_device');
  end if;

  if v_code.enforce_fingerprint
     and (select count(*) from public.trial_redemptions where fp_a = p_fp_a or fp_b = p_fp_b) >= v_code.max_per_device then
    return jsonb_build_object('ok', false, 'reason', 'used_device');
  end if;

  begin
    v_headers := nullif(current_setting('request.headers', true), '')::json;
    v_ip      := btrim(split_part(coalesce(v_headers ->> 'cf-connecting-ip', v_headers ->> 'x-real-ip', v_headers ->> 'x-forwarded-for', ''), ',', 1));
    v_country := v_headers ->> 'cf-ipcountry';
    v_ua      := left(v_headers ->> 'user-agent', 400);
  exception when others then
    v_ip := null; v_country := null; v_ua := null;
  end;

  v_first := nullif(left(btrim(coalesce(p_first, v_meta ->> 'first_name', '')), 80), '');
  v_last  := nullif(left(btrim(coalesce(p_last,  v_meta ->> 'last_name',  '')), 80), '');
  v_expires := now() + make_interval(hours => v_code.hours);

  insert into public.trial_redemptions
    (user_id, email, email_norm, first_name, last_name, code, device_id, fp_a, fp_b, ip, country, user_agent, expires_at)
  values
    (v_uid, v_email, v_norm, v_first, v_last, v_code.code, left(p_device_id, 100), left(p_fp_a, 100), left(p_fp_b, 100),
     nullif(v_ip, ''), v_country, v_ua, v_expires);

  return jsonb_build_object('ok', true, 'state', 'trial', 'expires_at', v_expires);
end;
$function$;

-- ---------------------------------------------------------------- what the app reads
create or replace function public.cc_access_state()
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $function$
  select jsonb_build_object(
    'signed_in',        auth.uid() is not null,
    'paid',             exists (select 1 from public.profiles p where p.id = auth.uid() and p.subscription_status = 'active'),
    'trial_active',     coalesce((select r.expires_at > now() from public.trial_redemptions r where r.user_id = auth.uid() order by r.started_at desc limit 1), false),
    'trial_used',       exists (select 1 from public.trial_redemptions r where r.user_id = auth.uid()),
    'trial_started_at', (select r.started_at from public.trial_redemptions r where r.user_id = auth.uid() order by r.started_at desc limit 1),
    'trial_expires_at', (select r.expires_at from public.trial_redemptions r where r.user_id = auth.uid() order by r.started_at desc limit 1),
    'offer_until',      (select case when c.annual_offer_on then r.expires_at + interval '24 hours' end
                           from public.trial_redemptions r join public.trial_codes c on c.code = r.code
                          where r.user_id = auth.uid() order by r.started_at desc limit 1),
    'now',              now()
  );
$function$;

revoke all on function public.redeem_trial(text, text, text, text, text, text) from public, anon;
grant execute on function public.redeem_trial(text, text, text, text, text, text) to authenticated;
revoke all on function public.cc_access_state() from public;
grant execute on function public.cc_access_state() to anon, authenticated;
revoke all on function public.trial_email_check(text) from public;
grant execute on function public.trial_email_check(text) to anon, authenticated;
revoke all on function public.cc_email_domain_blocked(text) from public, anon, authenticated;
revoke all on function public.has_active_trial() from public;
grant execute on function public.has_active_trial() to anon, authenticated;

-- ---------------------------------------------------------------- ROLLBACK
-- Seconds-fast undo of the one live edit (paid check back to subscription only):
--
--   create or replace function public.is_paid_member()
--   returns boolean language sql stable security definer set search_path to 'public'
--   as $f$
--     select exists (
--       select 1 from public.profiles
--       where id = auth.uid() and subscription_status = 'active'
--     );
--   $f$;
--
-- Softer off-switch that leaves everything in place (no new trials can start):
--   update public.trial_codes set active = false where code = 'vid1';
--
-- Full removal, after the function above is restored:
--   drop function if exists public.cc_access_state();
--   drop function if exists public.redeem_trial(text, text, text, text, text, text);
--   drop function if exists public.has_active_trial();
--   drop function if exists public.trial_email_check(text);
--   drop function if exists public.cc_email_domain_blocked(text);
--   drop function if exists public.cc_normalize_email(text);
--   drop table if exists public.trial_redemptions;
--   drop table if exists public.trial_blocked_domains;
--   drop table if exists public.trial_codes;
