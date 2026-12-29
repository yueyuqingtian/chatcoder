CREATE TABLE compaction_blocks (
    session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    compaction_id TEXT NOT NULL,
    block_index INTEGER NOT NULL,
    parent_compaction_id TEXT,
    merged_into TEXT,
    trigger TEXT,
    summary_message_id INTEGER,
    turn_start INTEGER,
    turn_end INTEGER,
    msg_id_start INTEGER,
    msg_id_end INTEGER,
    message_count INTEGER NOT NULL DEFAULT 0,
    raw_tokens INTEGER,
    post_tokens INTEGER,
    files_json TEXT NOT NULL DEFAULT '[]',
    tools_json TEXT NOT NULL DEFAULT '{}',
    topics_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT,
    first_at TEXT,
    last_at TEXT,
    restored INTEGER NOT NULL DEFAULT 0,
    merged INTEGER NOT NULL DEFAULT 0,
    source_ids TEXT NOT NULL,
    PRIMARY KEY(session_id,compaction_id)
);
CREATE TABLE compaction_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    compaction_id TEXT NOT NULL,
    session_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    turn_id INTEGER,
    seq_in_block INTEGER NOT NULL,
    sender_type TEXT NOT NULL,
    msg_type TEXT NOT NULL,
    tool_name TEXT NOT NULL DEFAULT '',
    file_paths TEXT NOT NULL DEFAULT '',
    token_est INTEGER NOT NULL DEFAULT 0,
    preview TEXT NOT NULL,
    body_text TEXT NOT NULL,
    tool_body TEXT,
    created_at TEXT,
    UNIQUE(session_id,compaction_id,message_id),
    FOREIGN KEY(session_id,compaction_id) REFERENCES compaction_blocks(session_id,compaction_id) ON DELETE CASCADE
);
CREATE INDEX ix_compaction_sequence ON compaction_blocks(session_id,block_index);
CREATE INDEX ix_compaction_message ON compaction_entries(session_id,message_id);
CREATE INDEX ix_compaction_tool ON compaction_entries(session_id,tool_name,message_id);
CREATE INDEX ix_compaction_turn ON compaction_entries(session_id,turn_id,message_id);
CREATE VIRTUAL TABLE compaction_entries_fts USING fts5(body_text,content='',contentless_delete=1,tokenize='trigram');
