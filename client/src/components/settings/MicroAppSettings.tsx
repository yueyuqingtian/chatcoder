/** 兼容设置页保留 React 控件；状态、读写回执与分页规则共用新版控制器。 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button, Collapse, Empty, Input } from "../ui";
import { communityDesk } from "../../plugins/settings/communityDesk";
import { blockPage, communityPath, type BlockKind } from "../../../../frontend/src/core/community";

export function MicroAppSettings() {
  const desk = communityDesk();
  const s = useSyncExternalStore(desk.subscribe, desk.read);
  const [query, search] = useState("");
  const [index, page] = useState({ users: 1, apps: 1 });
  useEffect(() => {
    desk.show();
    return () => desk.hide();
  }, [desk]);

  const group = (kind: BlockKind, human: string) => {
    const { total, pages, current, data } = blockPage(s.blocks?.[kind] ?? [], query, index[kind]);
    if (!total) return null;
    return <div className="mas-blocklist-group">
      <div className="mas-blocklist-title">
        按{human}（{total}）
        {pages > 1 && <>
          <Button variant="ghost" size="xs" aria-label={human+"上一页"} disabled={current===1}
            onClick={() => page({ ...index, [kind]: current - 1 })}>上一页</Button>
          <span>{current}/{pages}</span>
          <Button variant="ghost" size="xs" aria-label={human+"下一页"} disabled={current===pages}
            onClick={() => page({ ...index, [kind]: current + 1 })}>下一页</Button>
        </>}
      </div>
      {data.map(key => <div className="mas-blocklist-row" key={key}>
        <span className="mono">{key}</span>
        <Button variant="ghost" size="xs" aria-label={"解除屏蔽："+key} disabled={s.unblocking}
          onClick={() => void desk.remove(kind,key)}>解除</Button>
      </div>)}
    </div>;
  };
  const users = group("users","作者"), apps = group("apps","条目");
  return <div className="ui-card mas mas-compat">
    <div className="ui-card-row">
      <div className="ui-card-row-info">
        <div className="ui-card-row-title">微应用库位置</div>
        <div className="ui-card-row-desc">本机保存微应用的目录。升级应用不会移动已有文件。</div>
        <div className="mas-path mono">{s.readingRoot ? "读取中…" : s.root}</div>
        {(s.rootError || s.problem) && <p role="alert">{s.rootError || s.problem}</p>}
        {s.feedback && <p role="status">{s.feedback}</p>}
      </div>
      <div className="ui-card-row-control">
        <Button size="sm" variant="secondary" disabled={!s.root||!desk.host.reveal} onClick={()=>void desk.open("reveal")}>打开目录</Button>
        <Button size="sm" variant="ghost" disabled={!s.root||!desk.host.copy} onClick={()=>void desk.open("copy")}>复制</Button>
        <Button size="sm" variant="ghost" disabled={s.readingRoot} onClick={()=>void desk.readRoot()}>刷新</Button>
      </div>
    </div>
    <div className="ui-card-row">
      <div className="ui-card-row-info">
        <div className="ui-card-row-title">社区仓库地址</div>
        <div className="ui-card-row-desc">填写 owner/repository 或 GitHub 仓库地址。清空表示关闭，环境变量配置优先。</div>
        {s.repoError && <p role="alert">{s.repoError}</p>}
        {s.saved && <p role="status">已保存</p>}
        {!s.readable && !s.reading && <Button size="sm" onClick={()=>void desk.readSettings()}>重读仓库</Button>}
        {s.review && s.readable && <div>当前设置：{s.confirmed||"空"}
          <Button size="sm" onClick={()=>desk.discard()}>使用当前设置</Button>
          <Button size="sm" disabled={!!s.repo.trim()&&!communityPath(s.repo)} onClick={()=>desk.flush(true)}>保存草稿</Button>
        </div>}
      </div>
      <div className="ui-card-row-control">
        <Input className="mas-input" value={s.repo} disabled={!s.readable} maxLength={120}
          placeholder="owner/chatcoder-microapps" aria-invalid={!!s.repoError} aria-label="社区仓库地址"
          onChange={e=>desk.edit(e.target.value)} />
        <Button variant="ghost" size="sm" disabled={!desk.host.visit||!s.readable||s.pending||!communityPath(s.confirmed)}
          onClick={()=>void desk.open("visit")}>打开</Button>
      </div>
    </div>
    <div className="ui-card-row">
      <div className="ui-card-row-info">
        <div className="ui-card-row-title">屏蔽管理</div>
        <div className="ui-card-row-desc">按作者屏蔽会过滤其全部社区条目。只影响社区列表和安装，不影响本机副本。</div>
      </div>
      <div className="ui-card-row-control">
        <Button variant="secondary" size="sm" aria-expanded={s.visible} disabled={s.unblocking}
          onClick={()=>{search("");page({users:1,apps:1});desk.toggle(!s.visible);}}>
          {s.visible?"收起":"查看与解除"}
        </Button>
      </div>
    </div>
    <Collapse open={s.visible} className="in-gap">
      <div className="mas-blocklist">
        {s.blockError && <><p role="alert">{s.blockError}</p>
          <Button size="sm" disabled={s.readingBlocks||s.unblocking} onClick={()=>void desk.readBlocks()}>重读清单</Button></>}
        {s.readingBlocks && <p role="status">读取屏蔽清单中…</p>}
        {s.blockSuccess && <p role="status">已解除屏蔽</p>}
        {s.blocks && <>
          {!!(s.blocks.users.length+s.blocks.apps.length) && <Input value={query} aria-label="搜索屏蔽清单"
            placeholder="搜索作者或条目" onChange={e=>{search(e.target.value);page({users:1,apps:1});}}/>}
          {users}{apps}
          {!users&&!apps && <Empty size="sm" title={query?"没有匹配的作者或条目":"还没有屏蔽任何作者或条目"}/>}
        </>}
      </div>
    </Collapse>
  </div>;
}
