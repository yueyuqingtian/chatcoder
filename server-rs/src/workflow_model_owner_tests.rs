#[cfg(test)]
mod attempt_proof_tests {
    use super::*;

    #[test]
    fn only_the_latest_exact_readonly_text_checkpoint_is_eligible() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(r#"CREATE TABLE workflow_attempts(id INTEGER PRIMARY KEY,node_id INTEGER,agent_id INTEGER,status TEXT);
             CREATE TABLE agents(id INTEGER PRIMARY KEY,session_id INTEGER,workflow_node_id INTEGER,kind TEXT,subagent_mode TEXT,turn_id INTEGER);
             CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id INTEGER);
             CREATE TABLE workflow_messages(attempt_id INTEGER,kind TEXT,payload_json TEXT);
             INSERT INTO agents VALUES(4,1,3,'sub','readonly',NULL);
             INSERT INTO workflow_attempts VALUES(5,3,4,'interrupted');
             INSERT INTO workflow_messages VALUES(5,'answer','{"content":"fixture"}');"#).unwrap();
        assert_eq!(checkpoint_source(&c, 1, 3).unwrap(), Some(5));
        assert_eq!(checkpoint_source(&c, 1, 2).unwrap(), None);
        assert!(checkpoint_source(&c, 2, 3).is_err());
        c.execute_batch("INSERT INTO workflow_messages VALUES(5,'snapshot','[]');").unwrap();
        assert!(checkpoint_source(&c, 1, 3).is_err());
        c.execute_batch(r#"DELETE FROM workflow_messages WHERE kind='snapshot';
             INSERT INTO workflow_messages VALUES(5,'note','{"content":[]}');"#).unwrap();
        assert!(checkpoint_source(&c, 1, 3).is_err());
        c.execute_batch("DELETE FROM workflow_messages WHERE kind='note';
             INSERT INTO workflow_attempts VALUES(6,3,NULL,'interrupted');").unwrap();
        assert!(checkpoint_source(&c, 1, 3).is_err());
    }

    #[test]
    fn a_replacement_or_foreign_agent_is_not_the_original_attempt_owner() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE workflow_nodes(id INTEGER PRIMARY KEY,agent_id INTEGER,attempt_no INTEGER,status TEXT,kind TEXT);
            CREATE TABLE workflow_attempts(id INTEGER PRIMARY KEY,node_id INTEGER,agent_id INTEGER,attempt_no INTEGER,status TEXT);
            CREATE TABLE agents(id INTEGER PRIMARY KEY,session_id INTEGER,workflow_node_id INTEGER,kind TEXT,subagent_mode TEXT,status TEXT,turn_id INTEGER);
            CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id INTEGER);
            INSERT INTO workflow_nodes VALUES(3,4,2,'running','explore');
            INSERT INTO workflow_attempts VALUES(5,3,4,2,'running');
            INSERT INTO agents VALUES(4,1,3,'sub','readonly','running',NULL);").unwrap();
        let key = Key {sid:1,pid:2,fid:7,nid:3,seq:1};
        let claim = AttemptOwner {aid:4,attempt:5,number:2,turn:None};
        require_owner(&c,key,claim).unwrap();
        assert_eq!(note_attempt(&c,1,3).unwrap(), 5);
        c.execute_batch("UPDATE agents SET session_id=2 WHERE id=4;").unwrap();
        assert!(require_owner(&c,key,claim).is_err());
        c.execute_batch("UPDATE agents SET session_id=1 WHERE id=4;
            INSERT INTO workflow_attempts VALUES(6,3,4,2,'running');").unwrap();
        assert!(require_owner(&c,key,claim).is_err());
        c.execute_batch("UPDATE workflow_attempts SET status='interrupted' WHERE id=5;").unwrap();
        assert!(require_owner(&c,key,claim).is_err());
        assert_eq!(note_attempt(&c,1,3).unwrap(), 6);
        c.execute_batch("UPDATE workflow_nodes SET kind='gate' WHERE id=3;").unwrap();
        assert!(note_attempt(&c,1,3).is_err());
    }
}
