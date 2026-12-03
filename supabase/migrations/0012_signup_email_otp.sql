-- Signup OTP challenges are only read and changed by the signup Edge Function.
create table if not exists public.signup_email_otp_challenges (
  email text primary key,
  code_hash text not null,
  expires_at timestamptz not null,
  last_sent_at timestamptz not null,
  send_window_started_at timestamptz not null,
  send_count integer not null default 1 check (send_count between 1 and 5),
  attempts integer not null default 0 check (attempts between 0 and 5)
);

create table if not exists public.signup_email_otp_ip_limits (
  ip_hash text primary key,
  window_started_at timestamptz not null,
  send_count integer not null check (send_count between 1 and 20)
);

create index if not exists signup_email_otp_ip_limits_window_started_at_idx
  on public.signup_email_otp_ip_limits (window_started_at);

alter table public.signup_email_otp_challenges enable row level security;
alter table public.signup_email_otp_ip_limits enable row level security;

revoke all on public.signup_email_otp_challenges from public, anon, authenticated;
revoke all on public.signup_email_otp_ip_limits from public, anon, authenticated;
grant all on public.signup_email_otp_challenges to service_role;
grant all on public.signup_email_otp_ip_limits to service_role;

create or replace function public.issue_signup_email_otp(
  p_email text,
  p_code_hash text,
  p_expires_at timestamptz,
  p_ip_hash text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_last_sent_at timestamptz;
  v_email_window_started_at timestamptz;
  v_email_send_count integer;
  v_ip_window_started_at timestamptz;
  v_ip_send_count integer;
  v_has_email_challenge boolean;
  v_has_ip_limit boolean;
begin
  delete from public.signup_email_otp_ip_limits
   where window_started_at <= now() - interval '1 hour';

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('signup-otp-email:' || p_email, 0)
  );
  if p_ip_hash is not null then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('signup-otp-ip:' || p_ip_hash, 0)
    );
  end if;

  select c.last_sent_at, c.send_window_started_at, c.send_count
    into v_last_sent_at, v_email_window_started_at, v_email_send_count
    from public.signup_email_otp_challenges c
   where c.email = p_email
   for update;
  v_has_email_challenge := found;

  if v_has_email_challenge and v_last_sent_at > now() - interval '30 seconds' then
    return 'cooldown';
  end if;
  if v_has_email_challenge and v_email_window_started_at > now() - interval '1 hour' then
    if v_email_send_count >= 5 then
      return 'rate_limited';
    end if;
    v_email_send_count := v_email_send_count + 1;
  else
    v_email_window_started_at := now();
    v_email_send_count := 1;
  end if;

  if p_ip_hash is not null then
    select l.window_started_at, l.send_count
      into v_ip_window_started_at, v_ip_send_count
      from public.signup_email_otp_ip_limits l
     where l.ip_hash = p_ip_hash
     for update;
    v_has_ip_limit := found;

    if v_has_ip_limit and v_ip_window_started_at > now() - interval '1 hour' then
      if v_ip_send_count >= 20 then
        return 'rate_limited';
      end if;
      v_ip_send_count := v_ip_send_count + 1;
    else
      v_ip_window_started_at := now();
      v_ip_send_count := 1;
    end if;
  end if;

  insert into public.signup_email_otp_challenges (
    email, code_hash, expires_at, last_sent_at, send_window_started_at, send_count, attempts
  )
  values (
    p_email, p_code_hash, p_expires_at, now(), v_email_window_started_at, v_email_send_count, 0
  )
  on conflict (email) do update
    set code_hash = excluded.code_hash,
        expires_at = excluded.expires_at,
        last_sent_at = excluded.last_sent_at,
        send_window_started_at = excluded.send_window_started_at,
        send_count = excluded.send_count,
        attempts = 0;

  if p_ip_hash is not null then
    insert into public.signup_email_otp_ip_limits (ip_hash, window_started_at, send_count)
    values (p_ip_hash, v_ip_window_started_at, v_ip_send_count)
    on conflict (ip_hash) do update
      set window_started_at = excluded.window_started_at,
          send_count = excluded.send_count;
  end if;

  return 'sent';
end;
$$;

create or replace function public.consume_signup_email_otp(
  p_email text,
  p_code_hash text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code_hash text;
  v_expires_at timestamptz;
  v_attempts integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('signup-otp-email:' || p_email, 0)
  );

  select c.code_hash, c.expires_at, c.attempts
    into v_code_hash, v_expires_at, v_attempts
    from public.signup_email_otp_challenges c
   where c.email = p_email
   for update;
  if not found then
    return false;
  end if;

  if v_expires_at <= now() or v_attempts >= 5 then
    delete from public.signup_email_otp_challenges where email = p_email;
    return false;
  end if;

  if v_code_hash = p_code_hash then
    delete from public.signup_email_otp_challenges where email = p_email;
    return true;
  end if;

  update public.signup_email_otp_challenges
     set attempts = attempts + 1
   where email = p_email;
  return false;
end;
$$;

create or replace function public.lookup_signup_auth_user(p_email text)
returns table (user_id uuid, email_confirmed boolean)
language sql
security definer
set search_path = ''
as $$
  select u.id, (u.email_confirmed_at is not null or u.confirmed_at is not null)
    from auth.users u
   where lower(u.email) = p_email
   limit 1;
$$;

revoke all on function public.issue_signup_email_otp(text, text, timestamptz, text) from public, anon, authenticated;
revoke all on function public.consume_signup_email_otp(text, text) from public, anon, authenticated;
revoke all on function public.lookup_signup_auth_user(text) from public, anon, authenticated;
grant execute on function public.issue_signup_email_otp(text, text, timestamptz, text) to service_role;
grant execute on function public.consume_signup_email_otp(text, text) to service_role;
grant execute on function public.lookup_signup_auth_user(text) to service_role;
