-- Training page: operators can name the vehicles as they are on these streets, not only the detector's four COCO
-- types. tricycle includes e-trikes; multicab = the small Suzuki-type utility vans/pickups; pedicab = bicycle + sidecar.
-- training_sync.py collects them into training/vehicles/labels.csv; vehicle_types.py learns the types from them.
alter table public.training_items drop constraint if exists training_items_answer_class_check;
alter table public.training_items add constraint training_items_answer_class_check check (answer_class in
  ('car', 'motorcycle', 'tricycle', 'jeepney', 'multicab', 'van', 'bus', 'truck', 'bicycle', 'pedicab'));
