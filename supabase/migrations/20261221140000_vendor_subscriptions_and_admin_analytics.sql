create table if not exists public.vendor_subscriptions (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null,
  paystack_customer_code text,
  paystack_subscription_code text,
  status text not null default 'active'
    check (status in ('active', 'past_due', 'cancelled')),
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- No commission setting table is defined in the repository migrations.
-- Guard this fallback explicitly: 10% (1000 basis points) is only applied
-- until an authoritative platform_settings.commission_bps column is added.
create table if not exists public.platform_settings (
  id boolean primary key default true check (id),
  commission_bps integer not null default 1000
    check (commission_bps >= 0 and commission_bps <= 10000),
  updated_at timestamptz not null default now()
);

insert into public.platform_settings (id)
values (true)
on conflict (id) do nothing;

alter table public.platform_settings enable row level security;
revoke all on table public.platform_settings from public, anon, authenticated;

create unique index if not exists vendor_subscriptions_vendor_uidx
  on public.vendor_subscriptions(vendor_id);
create unique index if not exists vendor_subscriptions_paystack_code_uidx
  on public.vendor_subscriptions(paystack_subscription_code)
  where paystack_subscription_code is not null;

-- vendor_profiles is referenced by the application but is not defined in repository
-- migrations. Add the FK only when a live vendor_profiles table has a unique id.
do $$
begin
  if to_regclass('public.vendor_profiles') is not null
    and exists (
      select 1
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid
        and cardinality(c.conkey) = 1
        and a.attnum = c.conkey[1]
      where c.conrelid = 'public.vendor_profiles'::regclass
        and c.contype in ('p', 'u')
        and a.attname = 'id'
    )
    and not exists (
      select 1 from pg_constraint
      where conrelid = 'public.vendor_subscriptions'::regclass
        and conname = 'vendor_subscriptions_vendor_id_fkey'
    )
  then
    alter table public.vendor_subscriptions
      add constraint vendor_subscriptions_vendor_id_fkey
      foreign key (vendor_id) references public.vendor_profiles(id);
  end if;
end;
$$;

alter table public.vendor_subscriptions enable row level security;
revoke all on table public.vendor_subscriptions from public, anon, authenticated;

create or replace function public.admin_analytics()
returns table(
  paid_orders bigint,
  gross_revenue_kobo bigint,
  platform_commissions_kobo bigint,
  pending_vendor_payouts_kobo bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_gross bigint;
  v_commission_bps integer;
begin
  if not public.is_catalog_admin() then
    raise exception 'Administrator access required';
  end if;

  select coalesce(sum(o.total_kobo), 0)::bigint
    into v_gross
  from public.orders o
  where o.status = 'paid';

  select commission_bps
    into v_commission_bps
  from public.platform_settings
  where id = true;

  paid_orders := (select count(*)::bigint from public.orders o where o.status = 'paid');
  gross_revenue_kobo := v_gross;
  platform_commissions_kobo := v_gross * coalesce(v_commission_bps, 1000) / 10000;
  pending_vendor_payouts_kobo := (
    select coalesce(sum(p.amount_kobo), 0)::bigint
    from public.payout_requests p
    where p.status = 'pending'
  );
  return next;
end;
$$;

revoke all on function public.admin_analytics() from public, anon;
grant execute on function public.admin_analytics() to authenticated;
