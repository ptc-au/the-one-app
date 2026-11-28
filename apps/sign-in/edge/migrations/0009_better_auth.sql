-- A phone signed in by the code a browser showed (`PHONE_CODE` in `auth.ts`) says which browser's session that was.
alter table "session" add column "codeFrom" text;
