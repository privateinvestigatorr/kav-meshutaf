CREATE TABLE team_users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    username text NOT NULL UNIQUE,
    display_name text NOT NULL,
    password_hash text NOT NULL,
    role text NOT NULL CHECK (role IN ('admin', 'agent'))
);

CREATE TABLE web_sessions (
    token_hash bytea PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES team_users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX web_sessions_expiry_idx ON web_sessions (expires_at);

CREATE TABLE peers (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('person', 'group')),
    preferred_jid text NOT NULL,
    name text,
    name_priority smallint NOT NULL DEFAULT 0
);

CREATE TABLE peer_jids (
    jid text PRIMARY KEY,
    peer_id bigint NOT NULL REFERENCES peers(id)
);
CREATE INDEX peer_jids_peer_idx ON peer_jids (peer_id);

CREATE TABLE chats (
    peer_id bigint PRIMARY KEY REFERENCES peers(id),
    last_activity_at timestamptz NOT NULL DEFAULT 'epoch'
);
CREATE INDEX chats_activity_idx ON chats (last_activity_at DESC, peer_id DESC);

CREATE TABLE chat_redirects (
    old_id bigint PRIMARY KEY,
    chat_id bigint NOT NULL REFERENCES chats(peer_id)
);

CREATE TABLE wa_account (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    owner_id bigint NOT NULL REFERENCES peers(id),
    mode text NOT NULL CHECK (mode IN ('whatsapp', 'demo'))
);

CREATE TABLE wa_auth (
    key_type text NOT NULL,
    key_id text NOT NULL,
    encrypted_value bytea NOT NULL,
    PRIMARY KEY (key_type, key_id)
);

CREATE TABLE messages (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    chat_id bigint NOT NULL REFERENCES chats(peer_id),
    provider_id text NOT NULL,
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
CREATE INDEX messages_timeline_idx ON messages (chat_id, occurred_at DESC, id DESC);
CREATE INDEX messages_sender_idx ON messages (sender_id);
CREATE INDEX messages_unread_idx ON messages (chat_id, id) WHERE unread_eligible;
CREATE INDEX messages_queue_idx ON messages (id) WHERE dispatch = 'queued';

CREATE TABLE message_reads (
    user_id uuid NOT NULL REFERENCES team_users(id) ON DELETE CASCADE,
    message_id bigint NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, message_id)
);
CREATE INDEX message_reads_message_idx ON message_reads (message_id);

-- A receipt can arrive before the corresponding outbound message is synced.
CREATE TABLE wa_receipts (
    chat_id bigint NOT NULL REFERENCES chats(peer_id),
    provider_id text NOT NULL,
    delivery smallint NOT NULL CHECK (delivery BETWEEN 1 AND 3),
    PRIMARY KEY (chat_id, provider_id)
);
