# SQLite 备份与恢复：始终写入全新文件

备份、恢复和候选核验是服务程序的**本机维护命令**，不是 HTTP、IPC 或窗口功能。它们不启动服务、不访问提供商，也不选择默认用户库。示例均为假设的绝对路径；先准备自己控制、其他程序不会同时写入的私有本地目录。源和目标均须使用普通绝对文件名（.db、.sqlite、.sqlite3、.db3）；Windows 禁止 UNC、链接和重解析点。目标所在文件系统必须支持硬链接。目标的主文件、-wal、-shm、-journal 任一已存在都会拒绝，不覆盖、删除或原位修复。

### 1. 备份一份可以恢复的库

在带有相应程序的 PowerShell 终端执行（只举例）：

~~~powershell
$env:CHATCODER_SQLITE = 'D:\Synthetic\live\fixture.db'
$env:CHATCODER_SQLITE_RECOVERY_TARGET = 'D:\Synthetic\backup\snapshot-001.db'
& '.\chatcoder-server-rs.exe' --backup-db
~~~

仅 ok:true、退出码 0 表示成功；保留返回的 file_sha256 并把回执与备份分开保管。备份从 SQLite 的一致只读事务读出**已提交**的更改，包括尚未 checkpoint 的 WAL；不能只在资源管理器复制 .db 代替此操作。备份不升级旧格式。源打开为只读；活库 SQLite 的共享内存锁记账并不等于源文件完整目录永远字节不变。独占锁、损坏或未知结构拒绝，不会用空库代替。

### 2. 恢复到另一个新路径

优先使用由上一步生成且没有旁路文件的独立备份。核对从可信途径留存的回执，不要在发现损坏后对可疑副本重新算摘要并用它代替原回执。

~~~powershell
$env:CHATCODER_SQLITE = 'D:\Synthetic\backup\snapshot-001.db'
$env:CHATCODER_SQLITE_RECOVERY_TARGET = 'D:\Synthetic\recovered\candidate-001.db'
$env:CHATCODER_SQLITE_BACKUP_SHA256 = '<上次成功备份回执的64位十六进制file_sha256>'
& '.\chatcoder-server-rs.exe' --restore-db
~~~

恢复在目标目录中复制并校验同一份字节；只有摘要匹配且完整性、外键和支持的结构均通过，才在临时副本执行已列入白名单的升级。关闭、重开、复查、同步并发布全新文件。from_backup_sha256 是核对过的输入，file_sha256 是**输出**摘要，升级后两者可以不同。失败退出码 2；可安全换一个新目标或在锁释放后重试。异常退出可能留下未发布的随机名临时文件；命令不自动清理既有文件，也不改正在使用或已损坏的源。先验证新库，再另行决定是否人工切换，不要覆盖正在运行的库。

**界限。** 这是数据库逻辑快照；不是项目目录、附件实体、系统凭据与密钥或完整桌面环境的备份。本命令不加密、不签名、不验证来源；务必单独控制访问权限（Windows 文件继承目录 ACL）。输入或快照最大 16 GiB；备份步进与文件摘要分别有限时，不保证整项耗时。不提供电源故障、任意历史格式、磁盘故障或对抗同目录并发篡改的承诺。支持的历史增量与排除的结构沿用原有 schema-copy 白名单。

**上一代会话档案。** 旧版按 scope 共享的 profile 活动标记不代表任何具体会话。新增表只在新建档案或显式升级目标副本中出现，初始为空；旧 profile 数据和标记保持原样，不自动套用。原桌面库缺表仍按上一代目录校验打开，不会静默添加表；会话选择功能需先显式升级副本。已经存在的合法会话选择随备份保留；若选项指向其他项目、全局档案或已失去所属关系，则备份/恢复会拒绝。SQLite 只负责父记录存在与级联清理，业务层仍必须校验项目归属与作用域。

**维护者验证。** 运行独立合成黑盒（只读当前仓 SQL 与现成生成器）；Python 只用于测试。参数一必须是隔离构建目录下的实际 Rust exe，参数二必须是尚不存在的同级输出目录。结果包含可执行文件与验收脚本 SHA-256，不含用户库内容：

~~~powershell
python -I -B -X utf8 server-rs/tests/recovery_cli.py 'D:\myProject\chatcoder\tmp_kernel_1217\<build>\candidate.exe' 'D:\myProject\chatcoder\tmp_kernel_1217\be-recovery-<fresh-run>'
~~~

### 3. 只核对备份候选，不写回、不发布

候选 CLI 提供 `--verify-recovery-copy`。使用原备份成功回执里记录的 SHA-256，不要给不明文件临时重算一个摘要当作可信回执。只有在真正由你控制、其他进程/账户不能接触的**私有本机目录**中操作。指定全新工作文件名不是指定要写回的数据库：程序只在该父目录短暂落一整份随机名私有副本，不创建所指定的目标。磁盘空间至少要容下该备份，Windows 使用目录继承的访问控制且文件句柄只解决并发写/改名；不要用 Public、共享或活用户配置目录。崩溃或无法清理时可能留下这份未发布的临时副本，不能当正式档或自动清掉其它文件。

示例均为隔离合成路径：
~~~powershell
$env:CHATCODER_SQLITE = 'D:\Synthetic\backup\snapshot-001.db'
$env:CHATCODER_SQLITE_RECOVERY_TARGET = 'D:\Synthetic\private-verify\not-published-001.db'
$env:CHATCODER_SQLITE_BACKUP_SHA256 = '<原成功回执的 file_sha256>'
& '.\chatcoder-server-rs.exe' --verify-recovery-copy
~~~

成功说明原摘要匹配与同份私有只读检查完成。普通布局 `compatible / upgradeable`、精确可识别的桌面 catalog、APP_ID 是否相符三个值彼此独立。即使全部吻合，`desktop_adoptable:false` 和 `published:false` 仍不会变成 true：这不是正式桌面目录、应用身份、标记、锁、授权、附件或凭据的接纳。固定失败码和退出 2 不包含私有路径或业务记录。源须是已定稿的普通本机快照、不可有 WAL/SHM/journal；不猜默认库。真实备份、恢复、切换旧库分别使用自己的显式流程。本实现的合成终验未运行。

### Optional persisted attachment inventory

On the existing standalone `--verify-recovery-copy` only, the explicit environment value `CHATCODER_SQLITE_RECOVERY_ATTACHMENT_INVENTORY=1` adds `attachment_inventory` (unset: original output; other values rejected). Counts concern the two supported stored attachment metadata fields, not unique files or presence of bytes. No filename, path, JSON, inline bytes, credentials, or actual upload directory is emitted or opened. Historical absence of the collaboration column is separate from a completed zero count; malformed/unknown/over-budget similarly cannot be interpreted as zero. This qualification never adopts or publishes a profile. See [the source and acceptance boundary](../docs/refactor-handoffs/kernel/B2-v78-recovery-attachment-inventory-static.md).


### 可选：逐份验证手选附件的实体字节（V106，Windows）

在同一命令中同时设置 `CHATCODER_SQLITE_RECOVERY_ATTACHMENT_ROOT` 为私有普通本机固定盘目录 `<盘符>:\…\chatcoder-recovery-attachments-<标签>`，以及 `CHATCODER_SQLITE_RECOVERY_ATTACHMENT_MANIFEST_SHA256` 为**独立记录**的这份清单的 64 个小写十六进制 SHA-256；原 `CHATCODER_SQLITE_BACKUP_SHA256` 仍必须取原备份回执。不要把不明文件随手重算的哈希当作来源证明。两者都不设保持原行为，仅设一个拒绝。此模式不访问实际应用上传目录；只用你控制、其他进程或账户不能接触的显式私有副本。备份和临时工作目标不得在附件目录中；两者也不得指向日用或历史桌面档案目录。

清单固定名 `chatcoder-recovery-attachments-v1.json`，UTF‑8 JSON 对象恰含 `version:1`、原备份小写 `database_sha256`、`files` 数组。每件恰含 `file_id`（16 个小写十六进制、不重复）、`filename`（普通单段文档或媒体文件名）、`bytes`（非负整数）、`sha256`（64 个小写十六进制）。每件物理路径仅由已核清单导出为 `<root>\<file_id>\<filename>`。先核清单摘要，再最多验证 512 个文件；清单最多 1 MiB，单件最多 64 MiB，合计最多 512 MiB。不接受普通文件以外的标记、重解析、硬链接或替代路径/数据流；扩展名过滤不是秘密或恶意内容识别。16 个字符的目录名只用来标识清单对象，不代表它在旧库里有匹配项。

成功只增加 `attachment_sidecar`，其中 `status:"verified_curated_files"`、两个摘要及已核数量/字节数，始终 `database_coverage:"not_checked"`、`copied:false`。不是历史原件身份、完整备份或桌面接管证明，也不自动复制附件。V78 元数据计数可独立启用，不能把两个报告拼成旧档覆盖证明。校验预算不是系统硬超时；暂存关闭后在同一私有物理目录按随机路径清理，不防同账户恶意重放，异常可能有未发布残留；不要自动锁删其他文件。这是源码和类型签收，尚未在真实档案或已交首包上运行。

