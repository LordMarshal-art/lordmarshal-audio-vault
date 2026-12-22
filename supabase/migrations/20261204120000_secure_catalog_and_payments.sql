create table if not exists public.app_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.app_admins enable row level security;

create or replace function public.is_catalog_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.app_admins
    where user_id = auth.uid()
  );
$$;

revoke all on function public.is_catalog_admin() from public;
grant execute on function public.is_catalog_admin() to authenticated;

alter table public.orders add column if not exists paystack_reference text;
alter table public.orders add column if not exists paystack_authorization_url text;
alter table public.orders add column if not exists idempotency_key text;
alter table public.orders add column if not exists currency text not null default 'NGN';
alter table public.orders add column if not exists paid_at timestamptz;
create unique index if not exists orders_paystack_reference_uidx
  on public.orders(paystack_reference) where paystack_reference is not null;
create unique index if not exists orders_idempotency_uidx
  on public.orders(idempotency_key) where idempotency_key is not null;

alter table public.order_items add column if not exists product_id uuid;
alter table public.order_items add column if not exists license_id uuid;

alter table public.orders enable row level security;
alter table public.order_items enable row level security;

revoke all on table public.orders, public.order_items
  from public, anon, authenticated;

drop policy if exists "Deny direct client access" on public.orders;
create policy "Deny direct client access"
on public.orders as restrictive
for all
to anon, authenticated
using (false)
with check (false);

drop policy if exists "Deny direct client access" on public.order_items;
create policy "Deny direct client access"
on public.order_items as restrictive
for all
to anon, authenticated
using (false)
with check (false);

alter table public.products add column if not exists download_path text;
alter table public.products add column if not exists download_bucket text;

alter table public.download_entitlements add column if not exists order_id uuid;
alter table public.download_entitlements add column if not exists product_id uuid;
alter table public.download_entitlements add column if not exists license_id uuid;
alter table public.download_entitlements add column if not exists download_bucket text;
alter table public.download_entitlements add column if not exists download_path text;
alter table public.download_entitlements add column if not exists granted_at timestamptz not null default now();
alter table public.download_entitlements add column if not exists download_count integer not null default 0;
alter table public.download_entitlements add column if not exists max_downloads integer not null default 5;
alter table public.download_entitlements add column if not exists revoked_at timestamptz;

create unique index if not exists download_entitlements_unique_fulfillment
  on public.download_entitlements(
    order_id,
    product_id,
    coalesce(license_id, '00000000-0000-0000-0000-000000000000')
  );

create or replace function public.fulfill_paystack_order(
  p_order_id uuid,
  p_reference text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
begin
  select * into v_order
  from public.orders
  where id = p_order_id
  for update;

  if v_order.id is null then
    raise exception 'Order not found';
  end if;

  if v_order.paystack_reference is distinct from p_reference then
    raise exception 'Payment reference mismatch';
  end if;

  if v_order.status = 'paid' then
    return true;
  end if;

  insert into public.download_entitlements (
    order_id, user_id, product_id, license_id, file_label,
    download_bucket, download_path, max_downloads
  )
  select
    v_order.id,
    v_order.user_id,
    oi.product_id,
    oi.license_id,
    coalesce(p.title, 'Digital item'),
    coalesce(p.download_bucket, '485-downloads'),
    p.download_path,
    5
  from public.order_items oi
  join public.products p on p.id = oi.product_id
  where oi.order_id = v_order.id
    and p.download_path is not null
    and coalesce(p.download_bucket, '485-downloads') = '485-downloads'
  on conflict do nothing;

  update public.orders
  set status = 'paid', paid_at = coalesce(paid_at, now())
  where id = v_order.id;

  return true;
end;
$$;

revoke all on function public.fulfill_paystack_order(uuid, text) from public;
grant execute on function public.fulfill_paystack_order(uuid, text) to service_role;

create or replace function public.claim_download_entitlement(
  p_entitlement_id uuid,
  p_user_id uuid
)
returns table(download_bucket text, download_path text, file_label text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ent public.download_entitlements%rowtype;
begin
  select * into v_ent
  from public.download_entitlements
  where id = p_entitlement_id
  for update;

  if v_ent.id is null
    or v_ent.user_id is distinct from p_user_id
    or v_ent.revoked_at is not null
    or v_ent.download_count >= v_ent.max_downloads
    or v_ent.download_bucket is distinct from '485-downloads'
  then
    raise exception 'Download unavailable';
  end if;

  update public.download_entitlements
  set download_count = download_count + 1
  where id = p_entitlement_id;

  download_bucket := v_ent.download_bucket;
  download_path := v_ent.download_path;
  file_label := v_ent.file_label;
  return next;
end;
$$;

revoke all on function public.claim_download_entitlement(uuid, uuid) from public;
grant execute on function public.claim_download_entitlement(uuid, uuid) to service_role;

create table if not exists public.webhook_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null default 'paystack',
  event_id text not null,
  event_type text,
  payload jsonb,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  unique (provider, event_id)
);

alter table public.webhook_events enable row level security;
revoke all on table public.webhook_events from public, anon, authenticated;

alter table public.download_entitlements enable row level security;
drop policy if exists "Users read own entitlements" on public.download_entitlements;
create policy "Users read own entitlements"
on public.download_entitlements for select
to authenticated
using (user_id = auth.uid());

alter table public.catalog_items enable row level security;
drop policy if exists "Catalog public read" on public.catalog_items;
create policy "Catalog public read"
on public.catalog_items for select
to anon, authenticated
using (true);
drop policy if exists "Admins manage catalog" on public.catalog_items;
create policy "Admins manage catalog"
on public.catalog_items for all
to authenticated
using (public.is_catalog_admin())
with check (public.is_catalog_admin());

alter table public.products enable row level security;
drop policy if exists "Approved products public read" on public.products;
create policy "Approved products public read"
on public.products for select
to anon, authenticated
using (status = 'approved');
drop policy if exists "Admins manage products" on public.products;
create policy "Admins manage products"
on public.products for all
to authenticated
using (public.is_catalog_admin())
with check (public.is_catalog_admin());

drop policy if exists "Admins upload preview audio" on storage.objects;
create policy "Admins upload preview audio"
on storage.objects for all
to authenticated
using (bucket_id = '485-previews' and public.is_catalog_admin())
with check (bucket_id = '485-previews' and public.is_catalog_admin());

drop policy if exists "Admins upload artwork" on storage.objects;
create policy "Admins upload artwork"
on storage.objects for all
to authenticated
using (bucket_id = '485-artwork' and public.is_catalog_admin())
with check (bucket_id = '485-artwork' and public.is_catalog_admin());

drop policy if exists "Admins upload downloads" on storage.objects;
create policy "Admins upload downloads"
on storage.objects for all
to authenticated
using (bucket_id = '485-downloads' and public.is_catalog_admin())
with check (bucket_id = '485-downloads' and public.is_catalog_admin());
