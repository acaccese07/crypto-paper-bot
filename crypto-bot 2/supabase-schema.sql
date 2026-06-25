-- ============================================================
-- Crypto Paper Trader — Supabase schema
-- Paste this whole file into Supabase's SQL Editor and click Run.
-- ============================================================

-- Tables -------------------------------------------------------
create table if not exists bot_settings (
  id int primary key,
  cash numeric not null,
  total_deposited numeric not null,
  risk_pct numeric not null default 0.10,
  learning_rate numeric not null default 0.08,
  running boolean not null default true,
  updated_at timestamptz not null default now()
);

create table if not exists coin_state (
  coin_id text primary key,
  qty numeric not null default 0,
  avg_cost numeric not null default 0,
  weight_cross numeric not null default 0.4,
  weight_momentum numeric not null default 0.3,
  weight_rsi numeric not null default 0.3,
  last_buy_cross numeric not null default 0,
  last_buy_momentum numeric not null default 0,
  last_buy_rsi numeric not null default 0,
  last_trade_time timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists trades (
  id bigserial primary key,
  time timestamptz not null default now(),
  coin text not null,
  side text not null,
  price numeric,
  qty numeric,
  value numeric,
  score numeric,
  pnl numeric
);

-- Seed one row per coin the bot tracks
insert into coin_state (coin_id) values
  ('ripple'),('bitcoin'),('ethereum'),('solana'),('cardano'),('dogecoin')
on conflict (coin_id) do nothing;

-- Row-level security: anyone with the public anon key can READ,
-- nobody can write directly. All writes go through the functions
-- below, which run with elevated rights (security definer).
alter table bot_settings enable row level security;
alter table coin_state enable row level security;
alter table trades enable row level security;

create policy "public read bot_settings" on bot_settings for select using (true);
create policy "public read coin_state" on coin_state for select using (true);
create policy "public read trades" on trades for select using (true);

grant select on bot_settings, coin_state, trades to anon;

-- Write functions (called from the dashboard page) --------------
create or replace function init_bot(p_cash numeric)
returns void as $$
begin
  insert into bot_settings (id, cash, total_deposited, risk_pct, learning_rate, running)
  values (1, p_cash, p_cash, 0.10, 0.08, true)
  on conflict (id) do update set cash=p_cash, total_deposited=p_cash, running=true, updated_at=now();
end;
$$ language plpgsql security definer;

create or replace function set_bot_settings(p_risk_pct numeric, p_learning_rate numeric, p_running boolean)
returns void as $$
begin
  update bot_settings set risk_pct=p_risk_pct, learning_rate=p_learning_rate, running=p_running, updated_at=now() where id=1;
end;
$$ language plpgsql security definer;

create or replace function add_deposit(p_amount numeric)
returns void as $$
begin
  update bot_settings set cash = cash + p_amount, total_deposited = total_deposited + p_amount, updated_at = now() where id=1;
  insert into trades (coin, side, value) values ('', 'DEPOSIT', p_amount);
end;
$$ language plpgsql security definer;

create or replace function reset_bot(p_cash numeric)
returns void as $$
begin
  update bot_settings set cash=p_cash, total_deposited=p_cash, running=true, updated_at=now() where id=1;
  update coin_state set qty=0, avg_cost=0, weight_cross=0.4, weight_momentum=0.3, weight_rsi=0.3,
    last_buy_cross=0, last_buy_momentum=0, last_buy_rsi=0, last_trade_time=null, updated_at=now();
  delete from trades;
end;
$$ language plpgsql security definer;

grant execute on function init_bot(numeric) to anon;
grant execute on function set_bot_settings(numeric, numeric, boolean) to anon;
grant execute on function add_deposit(numeric) to anon;
grant execute on function reset_bot(numeric) to anon;
