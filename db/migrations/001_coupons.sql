CREATE TABLE coupons (
  id serial PRIMARY KEY,
  name text NOT NULL,
  stock integer NOT NULL CHECK (stock >= 0),
  claimed integer NOT NULL DEFAULT 0 CHECK (claimed >= 0 AND claimed <= stock)
);

CREATE TABLE claims (
  coupon_id integer NOT NULL REFERENCES coupons (id),
  member_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (coupon_id, member_id)
);
