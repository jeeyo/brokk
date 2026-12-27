-- Phase 10: FreshRSS, an event source read through its Google Reader API.
insert into integrations (name, capabilities) values ('freshrss', '{events,read}')
  on conflict (name) do nothing;
