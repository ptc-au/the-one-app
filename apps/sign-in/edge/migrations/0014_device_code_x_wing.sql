-- The X-Wing key an app published with its code (`DeviceCode` in `auth.ts`), which its person's key is encrypted to.
alter table "deviceCode" add column "xWing" text;
