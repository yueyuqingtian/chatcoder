//! plan-fix21-1 在可写的新桌面档案补齐旧版随包说明，不覆盖同名导入项、用户偏好或启动外部进程。
use crate::store::*;

pub(crate) fn seed(c:&Connection)->Result<()> {
    let entries=[
        ("microapp-create","微应用创建","创建带有交互界面的微应用，包含协议、界面规范与示例。",
         "制作结构图、看板或可反复调整的可视化结果",
         include_str!("../../server/app/resources/skills/microapp-create.md"),json!(["microapp","ui"])),
        ("interactive-ui","交互界面设计","生成交互界面原型、图表或多版式比选卡。",
         "设计界面原型、图表或对比多个版式",
         include_str!("../../server/app/resources/skills/interactive-ui.md"),json!(["ui","chart","diagram","interactive"])),
    ];
    for (name,display,description,trigger,body,tags) in entries {
        c.execute("INSERT INTO skills(name,display_name,description,source,content,\"trigger\",tools,tags,is_active,auto_load,meta)
            SELECT ?1,?2,?3,'builtin',?4,?5,'[]',?6,1,1,'{}'
            WHERE NOT EXISTS(SELECT 1 FROM skills WHERE name=?1 COLLATE NOCASE)",
            params![name,display,description,body,trigger,tags])?;
    }
    c.execute("INSERT INTO mcp_servers(name,display_name,description,source,transport,tools,is_active,meta)
         SELECT 'database','数据库连接','提供项目数据库连接列表、表结构读取、只读查询与受控写入工具。','builtin','builtin',?1,0,'{}'
         WHERE NOT EXISTS(SELECT 1 FROM mcp_servers WHERE name='database' COLLATE NOCASE)",
         [json!([
             {"name":"db_list_connections","description":"列出当前项目已启用的数据库连接"},
             {"name":"db_schema","description":"读取数据库表列表或指定表的列定义"},
             {"name":"db_query","description":"执行单条只读 SQL 查询（敏感列自动脱敏）"},
             {"name":"db_execute","description":"执行单条数据变更或 DDL 语句（受策略与审批保护）"}
         ])])?;
    Ok(())
}
fn active(c:&Connection)->Result<bool>{
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM mcp_servers WHERE source='builtin' AND name='database' AND transport='builtin' AND is_active=1)",[],|r|r.get(0))?)
}
pub const LIST:&str="mcp_database_db_list_connections";
pub use crate::addon_db_mcp::{EXECUTE, QUERY, SCHEMA};
pub fn is_db_tool(name: &str) -> bool {
    matches!(name, LIST | SCHEMA | QUERY | EXECUTE)
}
pub fn is_db_readonly(name: &str) -> bool {
    matches!(name, LIST | SCHEMA | QUERY)
}
pub async fn schemas(db:&Db)->Vec<V>{
    if !db.run(false,active).await.ok().unwrap_or(false) {
        return Vec::new();
    }
    let mut out = vec![json!({"type":"function","function":{
        "name":LIST,"description":"列出当前项目的数据库连接名称和类型，不包含账号或密码。",
        "parameters":{"type":"object","properties":{},"additionalProperties":false}
    }})];
    out.extend(crate::addon_db_mcp::schemas());
    out
}
pub fn list(c:&Connection,pid:i64)->Result {
    if !active(c)? {return Err(fail(409,"数据库连接器未启用"));}
    let items=rows(c,"SELECT d.name,d.kind FROM db_connections d JOIN projects p ON p.id=d.project_id
             WHERE d.project_id=? AND d.is_active=1 AND NOT p.archived ORDER BY d.id LIMIT 100",[pid])?;
    Ok(V::Array(items))
}
#[test]
fn installs_once_without_reenabling_disabled_skills(){
    let c=Connection::open_in_memory().unwrap();
    c.execute_batch(include_str!("../sql/tables.sql")).unwrap();
    seed(&c).unwrap();
    c.execute("UPDATE skills SET is_active=0",[]).unwrap();
    seed(&c).unwrap();
    assert_eq!(c.query_row("SELECT count(*) FROM skills WHERE is_active=0 AND length(content)>0",[],|r|r.get::<_,i64>(0)).unwrap(),2);
    assert!(!active(&c).unwrap());
    assert!(list(&c,1).is_err());
}
