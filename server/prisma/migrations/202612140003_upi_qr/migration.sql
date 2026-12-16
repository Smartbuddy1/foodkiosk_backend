ALTER TABLE orders ADD COLUMN razorpay_qr_id TEXT;
ALTER TABLE orders ADD COLUMN qr_expires_at DATETIME;
ALTER TABLE orders ADD COLUMN reserved_promo_id INTEGER;
CREATE UNIQUE INDEX orders_razorpay_qr_id_key ON orders(razorpay_qr_id);
