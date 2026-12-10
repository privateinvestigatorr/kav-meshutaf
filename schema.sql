CREATE TABLE IF NOT EXISTS team_users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    username text NOT NULL UNIQUE,
    display_name text NOT NULL,
    password_hash text NOT NULL,
    role text NOT NULL CHECK (role IN ('admin', 'agent'))
);

CREATE TABLE IF NOT EXISTS web_sessions (
    token_hash bytea PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES team_users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS web_sessions_expiry_idx ON web_sessions (expires_at);

CREATE TABLE IF NOT EXISTS peers (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('person', 'group')),
    preferred_jid text NOT NULL,
    name text,
    name_priority smallint NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS peer_jids (
    jid text PRIMARY KEY,
    peer_id bigint NOT NULL REFERENCES peers(id)
);
CREATE INDEX IF NOT EXISTS peer_jids_peer_idx ON peer_jids (peer_id);

CREATE TABLE IF NOT EXISTS chats (
    peer_id bigint PRIMARY KEY REFERENCES peers(id),
    last_activity_at timestamptz NOT NULL DEFAULT 'epoch'
);
CREATE INDEX IF NOT EXISTS chats_activity_idx ON chats (last_activity_at DESC, peer_id DESC);

CREATE TABLE IF NOT EXISTS chat_redirects (
    old_id bigint PRIMARY KEY,
    chat_id bigint NOT NULL REFERENCES chats(peer_id)
);

CREATE TABLE IF NOT EXISTS wa_account (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    owner_id bigint NOT NULL REFERENCES peers(id),
    mode text NOT NULL CHECK (mode IN ('whatsapp', 'demo'))
);

CREATE TABLE IF NOT EXISTS messages (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    chat_id bigint NOT NULL REFERENCES chats(peer_id),
    provider_id text NOT NULL,
    provider_jid text,
    sender_id bigint NOT NULL REFERENCES peers(id),
    outgoing boolean NOT NULL,
    kind text NOT NULL,
    body text NOT NULL,
    occurred_at timestamptz NOT NULL,
    payload bytea,
    delivery smallint NOT NULL CHECK (delivery BETWEEN 0 AND 3),
    unread_eligible boolean NOT NULL DEFAULT false,
    actor_id uuid REFERENCES team_users(id),
    request_id uuid,
    dispatch text CHECK (dispatch IN ('queued', 'sending', 'uncertain', 'complete')),
    UNIQUE (chat_id, provider_id, outgoing, sender_id),
    UNIQUE (actor_id, request_id),
    CHECK ((actor_id IS NULL) = (request_id IS NULL)),
    CHECK ((actor_id IS NULL) = (dispatch IS NULL))
);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS provider_jid text;
CREATE INDEX IF NOT EXISTS messages_timeline_idx ON messages (chat_id, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS messages_sender_idx ON messages (sender_id);
CREATE INDEX IF NOT EXISTS messages_unread_idx ON messages (chat_id, id) WHERE unread_eligible;
CREATE INDEX IF NOT EXISTS messages_queue_idx ON messages (id) WHERE dispatch = 'queued';

CREATE TABLE IF NOT EXISTS message_reads (
    user_id uuid NOT NULL REFERENCES team_users(id) ON DELETE CASCADE,
    message_id bigint NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS message_reads_message_idx ON message_reads (message_id);

-- Receipts may arrive while the outgoing message is still being registered.
CREATE TABLE IF NOT EXISTS wa_receipts (
    chat_id bigint NOT NULL REFERENCES chats(peer_id),
    provider_id text NOT NULL,
    delivery smallint NOT NULL CHECK (delivery BETWEEN 1 AND 3),
    PRIMARY KEY (chat_id, provider_id)
);
