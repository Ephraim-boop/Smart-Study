-- Track welcome-email eligibility and delivery without exposing the table to
-- browser clients. Only accounts created after this migration are eligible.
create table public.welcome_email_deliveries (
  user_id uuid primary key references auth.users(id) on delete cascade,
  status text not null check (status in ('pending', 'sending', 'sent', 'failed')),
  updated_at timestamptz not null default now(),
  sent_at timestamptz
);

alter table public.welcome_email_deliveries enable row level security;
revoke all on table public.welcome_email_deliveries from anon, authenticated;

create or replace function public.queue_welcome_email_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.welcome_email_deliveries (user_id, status)
  values (new.id, 'pending')
  on conflict (user_id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_queue_welcome_email
  after insert on auth.users
  for each row execute function public.queue_welcome_email_for_new_user();

create or replace function public.claim_welcome_email_delivery()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := auth.uid();
  current_status text;
  current_updated_at timestamptz;
  confirmed_at timestamptz;
begin
  if current_user_id is null then
    raise exception 'Authentication required';
  end if;

  select u.email_confirmed_at
    into confirmed_at
    from auth.users u
   where u.id = current_user_id;

  if confirmed_at is null then
    return 'not_confirmed';
  end if;

  select d.status, d.updated_at
    into current_status, current_updated_at
    from public.welcome_email_deliveries d
   where d.user_id = current_user_id
   for update;

  if not found then
    return 'not_eligible';
  end if;
  if current_status = 'sent' then
    return 'sent';
  end if;
  if current_status = 'sending' and current_updated_at > now() - interval '10 minutes' then
    return 'in_progress';
  end if;

  update public.welcome_email_deliveries
     set status = 'sending',
         updated_at = now(),
         sent_at = null
   where user_id = current_user_id;
  return 'claimed';
end;
$$;

create or replace function public.finish_welcome_email_delivery(was_sent boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or was_sent is null then
    raise exception 'Invalid delivery update';
  end if;

  update public.welcome_email_deliveries
     set status = case when was_sent then 'sent' else 'failed' end,
         updated_at = now(),
         sent_at = case when was_sent then now() else null end
   where user_id = auth.uid()
     and status = 'sending';

  if not found then
    raise exception 'No active welcome-email delivery';
  end if;
end;
$$;

revoke all on function public.queue_welcome_email_for_new_user() from public, anon, authenticated;
revoke all on function public.claim_welcome_email_delivery() from public, anon;
revoke all on function public.finish_welcome_email_delivery(boolean) from public, anon;
grant execute on function public.claim_welcome_email_delivery() to authenticated;
grant execute on function public.finish_welcome_email_delivery(boolean) to authenticated;
