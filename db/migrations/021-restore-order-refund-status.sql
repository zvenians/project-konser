BEGIN;

-- Static QRIS added PAYMENT_REJECTED but dropped the existing refund status.
-- Widen the constraint without updating any orders or changing their history.
ALTER TABLE orders
  DROP CONSTRAINT orders_status_check,
  ADD CONSTRAINT orders_status_check CHECK (
    status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED',
               'CANCELLED','EXPIRED','FAILED','REFUNDED')
  );

COMMIT;
