BEGIN;
-- Only a decision recorded before purchase with the exact allocated pool
-- and number of PDFs can resolve a historical hybrid admission.
WITH evidence AS (
 SELECT i.id, l.snapshot
 FROM order_items i JOIN orders o ON o.id=i.order_id
 CROSS JOIN LATERAL (
  SELECT a.details->'after' AS snapshot
  FROM audit_logs a JOIN users actor ON actor.id=a.actor_id
  WHERE a.action='CONFIGURE_LIVESTREAM_PACKAGE' AND a.resource_id=i.class_id::text
    AND a.created_at<=o.created_at AND actor.is_demo=o.is_demo
  ORDER BY a.created_at DESC,a.id DESC LIMIT 1
 ) l
 WHERE i.admits_venue IS NULL AND NOT i.email_only AND i.purchased_mode='LIVESTREAM'
   AND o.status='CONFIRMED' AND l.snapshot->>'confirmed'='true'
   AND l.snapshot->>'classId'=i.class_id::text AND l.snapshot->>'pdfClassId'=i.reserved_pool::text
   AND i.reserved_units>0 AND mod(i.reserved_units,i.quantity)=0
   AND l.snapshot->>'pdfUnits'=(i.reserved_units/i.quantity)::text
   AND l.snapshot->>'venueAdmission' IN ('true','false')
   AND i.reserved_units=(SELECT count(*) FROM ticket_allocations a JOIN ticket_inventory t ON t.id=a.ticket_id
    WHERE a.item_id=i.id AND t.class_id=i.reserved_pool AND t.is_demo=o.is_demo)
)
UPDATE order_items i SET admits_venue=(e.snapshot->>'venueAdmission')::boolean
 FROM evidence e WHERE i.id=e.id AND i.admits_venue IS NULL;
COMMIT;
