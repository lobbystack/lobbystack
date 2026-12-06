-- A calendar's reconcile turns a linked service off when its event type is
-- removed or hidden, and back on when it returns. It must never turn on a
-- service the owner turned off, so the row records whether the calendar was
-- what turned it off. Any change the owner makes to active clears it. The
-- table's row-level security covers the new column.
alter table public.services add column calendar_turned_off boolean not null default false;
