-- P12-12 (R2-P1209-02): the sign-in fence. The callback removes the Auth user of a sign-in that
-- found no account only after it has committed a row here, under the per-user transaction lock
-- that account creation (completeSignIn) also takes. Account creation reads this table under
-- the same lock and creates no account for a fenced user, so the removal of a fenced Auth user
-- can never take an account with it through the cascade of acc.user_account.
--
-- Additive only: one table, row level security on, and select and insert for the app role. No
-- foreign key (to auth.users or acc.user_account), no other index, no trigger, function, policy
-- or view, and no row. The app role may not change or remove a fence: a fence is never lifted.

create table acc.signin_fence (
  user_id uuid primary key,
  fenced_at timestamptz not null default now()
);

alter table acc.signin_fence enable row level security;

grant select, insert on acc.signin_fence to recalino_app;
