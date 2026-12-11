-- Sky Vault: Supabase Auth Profiles, User Settings, Personal Dashboard Persistence & Strict RLS

-- 1. Ensure public.profiles exists (standalone) and has role + system default theme
create table if not exists public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text not null default '',
  role text not null default 'user' check (role in ('user', 'admin')),
  plan_id text not null default 'free',
  theme_preference text not null default 'system' check (theme_preference in ('light', 'dark', 'system')),
  vault_used_bytes bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles
  add column if not exists role text not null default 'user' check (role in ('user', 'admin'));

alter table public.profiles
  alter column theme_preference set default 'system';

-- Harden profiles RLS (drop/recreate cleanly to guarantee strict ownership)
alter table public.profiles enable row level security;
alter table public.profiles force row level security;

drop policy if exists "Users can view own profile" on public.profiles;
drop policy if exists "Users can insert own profile" on public.profiles;
drop policy if exists "Users can update own profile" on public.profiles;
drop policy if exists "Users can delete own profile" on public.profiles;

create policy "Users can view own profile"
  on public.profiles for select
  to authenticated
  using (user_id = auth.uid());

create policy "Users can insert own profile"
  on public.profiles for insert
  to authenticated
  with check (user_id = auth.uid());

create policy "Users can update own profile"
  on public.profiles for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy "Users can delete own profile"
  on public.profiles for delete
  to authenticated
  using (user_id = auth.uid());

-- 2. USER SETTINGS TABLE (Per-user persisted preferences)
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  theme_preference text not null default 'system' check (theme_preference in ('light', 'dark', 'system')),
  default_section text not null default 'dashboard' check (
    default_section in (
      'dashboard', 'discover', 'accounts', 'native_vault',
      'drawers', 'backups', 'device_backup', 'recovery',
      'plans', 'svi', 'settings'
    )
  ),
  email_notifications boolean not null default true,
  security_alerts boolean not null default true,
  compact_mode boolean not null default false,
  preferences jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.user_settings enable row level security;
alter table public.user_settings force row level security;

drop policy if exists "Users can view own settings" on public.user_settings;
drop policy if exists "Users can insert own settings" on public.user_settings;
drop policy if exists "Users can update own settings" on public.user_settings;
drop policy if exists "Users can delete own settings" on public.user_settings;

create policy "Users can view own settings"
  on public.user_settings for select
  to authenticated
  using (user_id = auth.uid());

create policy "Users can insert own settings"
  on public.user_settings for insert
  to authenticated
  with check (user_id = auth.uid());

create policy "Users can update own settings"
  on public.user_settings for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy "Users can delete own settings"
  on public.user_settings for delete
  to authenticated
  using (user_id = auth.uid());

-- 3. USER DASHBOARD DATA TABLE (Per-user dashboard workspace notes, pinned shortcuts, and saved items)
create table if not exists public.user_dashboard_data (
  user_id uuid primary key references auth.users(id) on delete cascade,
  workspace_title text not null default 'My Sky Vault',
  dashboard_note text not null default '',
  pinned_sections jsonb not null default '["drawers","settings","plans"]'::jsonb,
  saved_items jsonb not null default '[]'::jsonb,
  dashboard_state jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.user_dashboard_data enable row level security;
alter table public.user_dashboard_data force row level security;

drop policy if exists "Users can view own dashboard data" on public.user_dashboard_data;
drop policy if exists "Users can insert own dashboard data" on public.user_dashboard_data;
drop policy if exists "Users can update own dashboard data" on public.user_dashboard_data;
drop policy if exists "Users can delete own dashboard data" on public.user_dashboard_data;

create policy "Users can view own dashboard data"
  on public.user_dashboard_data for select
  to authenticated
  using (user_id = auth.uid());

create policy "Users can insert own dashboard data"
  on public.user_dashboard_data for insert
  to authenticated
  with check (user_id = auth.uid());

create policy "Users can update own dashboard data"
  on public.user_dashboard_data for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy "Users can delete own dashboard data"
  on public.user_dashboard_data for delete
  to authenticated
  using (user_id = auth.uid());

-- Restrict anonymous access while allowing authenticated RLS access
revoke all on public.profiles from anon;
revoke all on public.user_settings from anon;
revoke all on public.user_dashboard_data from anon;

grant select, insert, update, delete on public.profiles to authenticated;
grant select, insert, update, delete on public.user_settings to authenticated;
grant select, insert, update, delete on public.user_dashboard_data to authenticated;

-- 4. UPDATED_AT TIMESTAMP HELPER
create or replace function public.sv_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_profiles_updated_at on public.profiles;
create trigger trg_profiles_updated_at
  before update on public.profiles
  for each row execute function public.sv_touch_updated_at();

drop trigger if exists trg_user_settings_updated_at on public.user_settings;
create trigger trg_user_settings_updated_at
  before update on public.user_settings
  for each row execute function public.sv_touch_updated_at();

drop trigger if exists trg_user_dashboard_data_updated_at on public.user_dashboard_data;
create trigger trg_user_dashboard_data_updated_at
  before update on public.user_dashboard_data
  for each row execute function public.sv_touch_updated_at();

-- 5. AUTOMATIC USER INITIALIZATION TRIGGER ON SUPABASE AUTH REGISTRATION
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text;
  v_full_name text;
  v_theme text;
begin
  v_email := coalesce(nullif(trim(new.email), ''), new.id::text || '@users.skyvault.local');
  v_full_name := coalesce(
    nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''),
    nullif(trim(new.raw_user_meta_data ->> 'name'), ''),
    nullif(split_part(v_email, '@', 1), ''),
    'Sky Vault User'
  );
  v_theme := case
    when (new.raw_user_meta_data ->> 'theme_preference') in ('light', 'dark', 'system')
      then (new.raw_user_meta_data ->> 'theme_preference')
    else 'system'
  end;

  insert into public.profiles (
    user_id, email, full_name, role, plan_id, theme_preference, vault_used_bytes
  ) values (
    new.id, v_email, left(v_full_name, 80), 'user', 'free', v_theme, 0
  )
  on conflict (user_id) do nothing;

  insert into public.user_settings (
    user_id, theme_preference, default_section, email_notifications, security_alerts, compact_mode, preferences
  ) values (
    new.id, v_theme, 'dashboard', true, true, false, '{}'::jsonb
  )
  on conflict (user_id) do nothing;

  insert into public.user_dashboard_data (
    user_id, workspace_title, dashboard_note, pinned_sections, saved_items, dashboard_state
  ) values (
    new.id,
    'My Sky Vault',
    '',
    '["drawers","settings","plans"]'::jsonb,
    '[]'::jsonb,
    '{}'::jsonb
  )
  on conflict (user_id) do nothing;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 6. BACKFILL EXISTING AUTH USERS IF ANY EXIST WITHOUT ROWS
insert into public.profiles (user_id, email, full_name, role, plan_id, theme_preference, vault_used_bytes)
select
  u.id,
  coalesce(nullif(trim(u.email), ''), u.id::text || '@users.skyvault.local'),
  left(coalesce(nullif(trim(u.raw_user_meta_data ->> 'full_name'), ''), nullif(split_part(coalesce(u.email, ''), '@', 1), ''), 'Sky Vault User'), 80),
  'user',
  'free',
  'system',
  0
from auth.users u
on conflict (user_id) do nothing;

insert into public.user_settings (user_id)
select u.id from auth.users u
on conflict (user_id) do nothing;

insert into public.user_dashboard_data (user_id)
select u.id from auth.users u
on conflict (user_id) do nothing;
