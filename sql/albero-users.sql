-- Storefront customer accounts (albero-site).
--
-- Purely additive: creates dbo.Albero_Users and its own indexes only when they
-- are missing. It never alters, drops or references any other object of the
-- database, so it is safe to run more than once.
--
-- Column vs JSON:
--   * real columns hold what is looked up, constrained or security relevant
--     (id, e-mail, password hash, verification state/token, welcome code,
--     newsletter flag, timestamps, revision);
--   * profile_json holds every other field the site stores on the account
--     (wishlist, consent records, consent history, anything added later), so
--     a new site field does not need a schema change.
--
-- Collations are explicit so behaviour does not depend on the database
-- default: e-mail is case-insensitive (the unique index is the uniqueness
-- check), id and verification token are compared byte for byte.
IF OBJECT_ID(N'dbo.Albero_Users', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.Albero_Users (
    id nvarchar(80) COLLATE Latin1_General_100_BIN2 NOT NULL,
    email nvarchar(320) COLLATE Latin1_General_100_CI_AS NOT NULL,
    password_hash nvarchar(512) NOT NULL,
    first_name nvarchar(200) NOT NULL CONSTRAINT DF_Albero_Users_first_name DEFAULT N'',
    last_name nvarchar(200) NOT NULL CONSTRAINT DF_Albero_Users_last_name DEFAULT N'',
    email_verified bit NOT NULL CONSTRAINT DF_Albero_Users_email_verified DEFAULT 0,
    verification_token nvarchar(200) COLLATE Latin1_General_100_BIN2 NULL,
    discount_code nvarchar(80) NULL,
    discount_used bit NOT NULL CONSTRAINT DF_Albero_Users_discount_used DEFAULT 0,
    newsletter_subscribed bit NOT NULL CONSTRAINT DF_Albero_Users_newsletter_subscribed DEFAULT 0,
    profile_json nvarchar(max) NOT NULL CONSTRAINT DF_Albero_Users_profile_json DEFAULT N'{}',
    revision int NOT NULL CONSTRAINT DF_Albero_Users_revision DEFAULT 1,
    created_at datetime2(3) NOT NULL,
    updated_at datetime2(3) NOT NULL,
    migrated_at datetime2(3) NULL,
    CONSTRAINT PK_Albero_Users PRIMARY KEY CLUSTERED (id),
    CONSTRAINT CK_Albero_Users_id CHECK (LEN(id) > 0),
    CONSTRAINT CK_Albero_Users_email CHECK (LEN(email) > 2),
    CONSTRAINT CK_Albero_Users_password_hash CHECK (LEN(password_hash) > 0),
    CONSTRAINT CK_Albero_Users_revision CHECK (revision > 0),
    CONSTRAINT CK_Albero_Users_profile_json CHECK (ISJSON(profile_json) = 1)
  );
END

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = N'UX_Albero_Users_email'
    AND object_id = OBJECT_ID(N'dbo.Albero_Users', N'U')
)
BEGIN
  CREATE UNIQUE INDEX UX_Albero_Users_email
    ON dbo.Albero_Users(email);
END

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = N'IX_Albero_Users_verification_token'
    AND object_id = OBJECT_ID(N'dbo.Albero_Users', N'U')
)
BEGIN
  CREATE INDEX IX_Albero_Users_verification_token
    ON dbo.Albero_Users(verification_token);
END

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = N'IX_Albero_Users_discount_code'
    AND object_id = OBJECT_ID(N'dbo.Albero_Users', N'U')
)
BEGIN
  CREATE INDEX IX_Albero_Users_discount_code
    ON dbo.Albero_Users(discount_code, discount_used);
END

-- If the installer is run by a different SQL login, grant these to the API login:
-- GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.Albero_Users TO [your_api_user];
