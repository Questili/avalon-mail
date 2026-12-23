-- Google-signed-in accounts read and send through the Gmail API, which has no UIDs. The rest of the
-- app addresses a message as (folder, uid), so each label keeps its own numbering here, with the
-- same promises an IMAP server makes: a uid is never reused within a uid_validity.
CREATE TABLE IF NOT EXISTS gmail_accounts (
  account_id UUID PRIMARY KEY REFERENCES email_accounts(id) ON DELETE CASCADE,
  -- Where the next users.history.list starts. NULL until the first connect.
  history_id TEXT,
  modseq BIGINT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS gmail_labels (
  account_id UUID NOT NULL REFERENCES email_accounts(id) ON DELETE CASCADE,
  label_id TEXT NOT NULL,
  uid_validity BIGINT NOT NULL,
  uid_next BIGINT NOT NULL DEFAULT 1,
  highest_modseq BIGINT NOT NULL DEFAULT 1,
  -- When the whole label was last listed. NULL means its rows are not known to be complete.
  listed_at TIMESTAMPTZ,
  PRIMARY KEY (account_id, label_id)
);

CREATE TABLE IF NOT EXISTS gmail_uids (
  account_id UUID NOT NULL REFERENCES email_accounts(id) ON DELETE CASCADE,
  label_id TEXT NOT NULL,
  uid BIGINT NOT NULL,
  gmail_id TEXT NOT NULL,
  seen BOOLEAN NOT NULL DEFAULT true,
  flagged BOOLEAN NOT NULL DEFAULT false,
  -- Flags Gmail has no label for (\Answered, $Forwarded): kept here only.
  flags TEXT[] NOT NULL DEFAULT '{}',
  modseq BIGINT NOT NULL DEFAULT 1,
  -- The Message-ID the app gave a draft. Gmail replaces it with its own.
  own_message_id TEXT,
  PRIMARY KEY (account_id, label_id, uid),
  UNIQUE (account_id, label_id, gmail_id)
);
CREATE INDEX IF NOT EXISTS idx_gmail_uids_message ON gmail_uids (account_id, gmail_id);
