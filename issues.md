# issues.md — PDF 目录（outline）提取问题记录

记录时间：2026-12-09 · 范围：`host/plugins/vfs-index` + `host/platform/native/pdfium`
状态标记：`已修` = 代码已改并有验证证据；`未决` = 已知缺陷，尚未处理。

---

## 1. 中文标题 normalize 后为空，目录锚点全部丢失

- **状态**：已修
- **现象**：论文/中文书能解析出 14 条目录条目，但正文锚点 `anchors` 为 0，所有 `pageStart` 退化成 0。
- **病根**：`normalizeForMatch` 用 `.replace(/[^\p{L}\p{N}]/g, '')`，缺少 `u` 标志。`\p{L}` 在非 `u` 模式下不按 Unicode 属性解释，中文标题被整串删除，正文与目录条目永远匹配不上。
- **修法**：正则加 `u` 标志（`/gu`）；所有 `\p{...}` 类正则统一要求 `u`。
- **证据**：修前 `[dbg] toc entries 14 / anchors 0 []`；修后 `[dbg] [[2,11],[5,17],[8,30]] entries 10`，`smt.pdf` 200/200 页码全对。

## 2. 印刷页码 ≠ PDF 页码，目录页码整体错位

- **状态**：已修
- **现象**：`smt.pdf` 目录写“第 1 章 /3”，实际首章在 PDF 第 14 页（p12 = 印刷第 1 页，p13 空白）。直接用印刷页码会整体偏移 11–13 页。
- **病根**：目录里的页码是印刷页码，前置页（封面、版权、前言）不计入编号，两者不存在固定差值。
- **修法**：用正文中真实出现的标题页反推每条偏移 `(bodyPage - printedIndex)`，取**众数**（中位数兜底抗 OCR 异常），再给同篇内条目统一加偏移。
- **证据**：`第 1 章 表面组装技术基础` → p14，`第 2 章 工艺辅料` → p70，`第 3 章 核心工艺` → p85，与目录真值一致。

## 3. 目录页自身条目被当成正文标题

- **状态**：已修
- **现象**：outline 顶部出现 `Table of Contents`、`List of Figures`、`Index`、`Bibliography`、`References` 等节点，且页码指向目录页。
- **病根**：目录解析只认“标题 + 页码”的形状，而这些条目本身就长这样；前置页（front matter）里的条目没有页码语义。
- **修法**：目录条目过滤 `^(list of|index|bibliography|references|table of contents|contents)$`（大小写不敏感），并按 `frontMatterIndexes` 排除前置页上的条目。
- **证据**：4 本真实 PDF 首节点均为真实章标题（`第 1 章 …` / `Chapter 1 …` / `Acknowledgements` / `Dedication`），无目录自引用节点。

## 4. 稀疏页把自己的标题字号当成正文字号，标题被误杀

- **状态**：已修（本次收尾修复）
- **现象**：强制走排版通道时，`smt.pdf` 只剩 1 个节点；封面页、篇首页（整页只有一两行）上的真标题全部丢失。
- **病根**：`buildTypographyOutline` 算 `pageBody = max(globalBodySize, estimatePageBodySize(pageLines))`。一行大标题的页，页内字号众数就是标题字号，于是阈值被抬到标题之上，`size >= body*1.12` 永不成立。
- **修法**：页内行数 `< 10` 时不做页级估计，直接回落到全局正文基准（新增常量 `MIN_LINES_FOR_PAGE_BODY = 10`）。
- **证据**：修复前 `typedNodes=1`；修复后 `smt.pdf hints=460p / typedNodes=170 / matched=170 / pageOk=170`（170 个节点与目录页真值 1:1，页码 170/170 全对）。

## 5. `WORD_PATTERN` 无用转义导致 eslint 报错

- **状态**：已修（本次收尾修复）
- **现象**：`eslint` 在 `host/plugins/vfs-index/src/pdf-outline.ts:108` 报 `no-useless-escape`（error），门禁 exit 1。
- **病根**：`/[A-Za-z]+(?:['’\-][A-Za-z]+)*/g` 字符类里的 `\-` 无需转义。
- **修法**：`-` 放到字符类末尾：`/['’-]/`。
- **证据**：`eslint` 覆盖 12 个相关文件 → `ESLINT_EXIT=0`。

## 6. `Math.max(...tocPageIndexes)` 大目录可能爆栈

- **状态**：已修
- **现象**：超大目录（数千条）时 `buildPdfOutline` 抛 `RangeError: Maximum call stack size exceeded`。
- **病根**：展开运算符把整个数组当实参传入，参数数量受调用栈限制。
- **修法**：改为 `Array.from(...)` + 归约求最大值。
- **证据**：`tsc --noEmit` 干净，测试与真实 PDF 均正常。

## 7. `NOISE_TITLE_PATTERNS` 里的 `/iu`、`/u` 在目标运行时不稳

- **状态**：已修
- **现象**：Electron/Node 目标环境下部分带 `u` 标志的噪声正则会抛异常或匹配异常。
- **病根**：这些模式本身不含 Unicode 属性转义，`u` 只是历史遗留。
- **修法**：统一降级为 `/i`。
- **证据**：`smt.pdf` 等 4 本真实 PDF 解析无异常，全量测试通过。

## 8. 回填脚本无法走 `updateOutlineJsonRow`（L11 仓储未集成）

- **状态**：已绕过（环境限制，非产品缺陷）
- **现象**：临时回填测试调用 `updateOutlineJsonRow` 抛 `Error: L11 vfsRepo.files.updatePdfOutlineJson 未集成（待 ds-mig/L11-vfs-repos 合入）`。
- **病根**：本地仓库的 L11 仓储层仍是桩实现，只有应用运行时注入真实实现。
- **修法**：回填脚本改用同一条 SQL `update files set outline_json = ?2 where id = ?1` 直接写库；产品侧回填仍走 `pdf-runtime.ts` 的官方路径。
- **证据**：4 行 `outline_json` 全部写成 v3，`json_extract(outline_json,'$.v')=3` 计数 4/4。

## 9. better-sqlite3 不支持 `?1`/`?2` 位置绑定

- **状态**：已绕过（测试脚手架问题）
- **现象**：`stmt.all(50, 3)` / `stmt.all([50, 3])` 对含 `?1`/`?2` 的 SQL 均抛 `RangeError: Too many parameter values were provided`。
- **病根**：better-sqlite3 把 `?N` 当编号参数，只接受对象绑定 `{1: v1, 2: v2}`；仓储层写的是 rusqlite 风格的 `?1`/`?2` + 数组。
- **修法**：测试适配层探测 SQL 中是否含 `?\d`，命中则把数组转成 `{1:…, 2:…}` 编号对象再绑定。
- **证据**：`db.prepare(sql).all({1:50,2:3})` 返回 4 行；回填测试 exit 0。

---

## 待办 / 未决

1. **论文类 PDF 排版通道弱**：`01-tiku` 11/47、`02-qi` 10/27 命中。原因是论文章标题多为 body-size 加粗、且夹带封面/致谢/目录散文。这两类文档生产上走目录通道，故暂不阻塞；若要支持“论文无目录”，需要引入“页内位置 + 前后空行”信号。
2. **无目录中文书未做正面验收**：排版通道的 smt 验证是把目录页置空后强制走该通道，尚未拿到一本真实“零目录”中文书做端到端验收。
3. **`issues.md` 之外的既有脏工作区**：`host/plugins/llm`、`src/features/pdf`、`host/platform/storage` 等改动来自其他工作流，本次未触碰。

---

## 验证命令

```bash
# 类型检查
NODE_OPTIONS=--max-old-space-size=6144 node ./node_modules/typescript/bin/tsc -p tsconfig.json --noEmit

# outline 相关单测
./node_modules/.bin/vitest run -c vitest.host.config.ts host/plugins/vfs-index/tests/pdf-outline

# vfs-index 全量
./node_modules/.bin/vitest run -c vitest.host.config.ts host/plugins/vfs-index

# eslint
NODE_OPTIONS=--max-old-space-size=3072 node ./node_modules/eslint/bin/eslint.js \
  host/plugins/vfs-index/src/pdf-outline.ts host/plugins/vfs-index/src/pdf-text.ts \
  host/plugins/vfs-index/src/pdf-runtime.ts host/plugins/vfs-index/repository/pdf.ts \
  host/platform/native/pdfium/api.ts host/platform/native/pdfium/index.ts
```

最近一次结果：`tsc EXIT=0`；`vfs-index` 54 文件 / 458 用例全绿；叠加 `vfs-handlers` + `pdfium` 共 81 文件 / 694 用例（其中 `embedding-owner-errors` 并行跑时因固定端口 `EADDRINUSE` 失败，单跑 3/3 通过）；`eslint EXIT=0`。

## 真实库状态

- 数据库：`/root/.local/share/deep-student-local/slots/slotA/databases/vfs.db`
- `outline_json` 全部为 `v3`（`PDF_OUTLINE_PAYLOAD_VERSION = 3`），`missing_v3 = 0`
- 备份：`/root/backups/pdf-outline-v1-backup-20261209.json`（v1 原值）、`/root/backups/pdf-outline-v2-backup-2026-12-09T09-51-36-624Z.json`（v2）
- 结果：

| 文件 | 节点 | 一级 | 首节点 |
|---|---|---|---|
| smt（460 页中文书） | 200 | 16 | 第 1 章 表面组装技术基础 p14 |
| 01-tiku | 71 | 7 | Acknowledgements |
| 02-qi | 50 | 6 | Dedication |
| 03-sanapala | 43 | 10 | Dedication |

## 10. Web 文件库看不到 PDF（已修）

**现象**：4 本 PDF 在库里 `status='active'`，桌面端可搜到，但 Web 端文件库树里完全不出现。

**病根**：Web 文件库按 `dstu_folder_get_tree` 渲染 = `folders` + `folder_items`；4 本 PDF 只有 `files` 行，没有任何 `folder_items` 记录（唯一一条 smt 的 item `folder_id IS NULL`，根级孤儿同样不渲染）。搜索走 `files` 表（`dstu_search` → `searchTextbooksWithConn`），所以"能搜到但看不到"。

**修法**：走 Web 自身 WS 通道（`/api/auth/session` 取 session → `wss:///api/ws` 需 `Origin` 与 `Host` 同源）调用官方命令 `dstu_folder_create` + `dstu_folder_add_item(itemType:'file')`，建根级文件夹「PDF 教材」并挂 4 本。

**验证**：`dstu_folder_get_tree` 返回 `附件(1) | 记忆(0) | PDF 教材(4)`；`folder_items` 10 行、`folder_id IS NULL` 孤儿 0 行、PDF item 4 条；服务重启后仍在。

## 11. `vfs_get_pdf_outline` 被 ACL 拒绝（已修）

**现象**：Web 端调用目录返回 `Command vfs_get_pdf_outline not allowed by ACL`，v3 目录永远取不到（与提取质量无关）。

**病根**：`resources/app/permissions/application-commands.toml` 白名单只收了 `vfs_get_pdf_processing_status`，漏了 `vfs_get_pdf_outline`；ACL 在进程启动时从该文件构造。

**修法**：白名单补 `"vfs_get_pdf_outline"`；`host/e2e/security/kernel-acl.test.ts` 增加回归断言 `acl.denial('vfs_get_pdf_outline', MAIN) === null`。

**验证**：`kernel-acl.test.ts` 8/8 通过；`tsc --noEmit` EXIT=0；重启 `deep-student-web` 后 WS 实测 4 本 PDF 均返回目录 —— 71/50/43/200 节点，smt 首节点 `第 1 章 表面组装技术基础` p14。

## 12. `dstu_search` 同一条 PDF 返回两条结果（已修）

**现象**：`dstu_search('smt')` 返回两条同 `id`（`file_yxeBxTOfY0`）的 `textbook` 卡片，`resourceId` 一条 `res_Ohn…`、一条 sha256；UI 侧还会撞 React key。

**病根**：`searchAll` 未按类型过滤时把 `search_textbooks`（读 `files` + `resources`）与 `search_files`（读 `files`）两条通路的结果直接 `push` 进同一数组，PDF 被两个分支各命中一次；原测试把这个重复当成了 Rust 对齐行为写进断言。

**修法**：新增 `dedupeNodesById`，合并后按 `node.id` 去重、保留首个（textbook 分支在前，带 resource-backed id 与阅读进度）。

**验证**：`dstu-content-search.test.ts` 8/8 通过（含新增「同一 PDF 只出一条」用例）；线上 WS 实测 `smt` 由 2 条变 1 条、`pbga` 由 4 条变 3 条，id 无重复。

## 13. `CURRENT_SCHEMA_VERSION` 与最新迁移脱节（已修）

**现象**：`host/plugins/vfs/tests/database.test.ts` 的 `test_current_schema_version_in_sync`、`test_migrations_idempotent`、`test_migration_011_idempotent` 三条失败——新增 `V20261209__pdf_outline_json.sql` 后最大值变 20261209，常量仍是 20261202。

**病根**：上一轮加 outline 迁移时只更新了 `definitions/vfs.ts` 的注册表，漏了三处版本常量/断言。

**修法**：`portable.ts` 的 `CURRENT_SCHEMA_VERSION` → 20261209；`backup/src/migrations.ts` 的 `VFS_VERSIONS` 追加 20261209；`review/tests/mastery.test.ts` 两处 vfs 期望版本同步。

**验证**：`storage/tests + vfs/tests/database.test.ts` → 77 文件 / 817 用例通过；`tsc --noEmit` EXIT=0。

## 14. `restore.test.ts` 写失败用例改为 UID 无关注入（已修）

**原现象**：`test_restore_handles_write_failure_gracefully` 期望 `job.error` 匹配 `/IO|Permission|denied|permission|read-only/`，本机（root）实际得到 `VFS 恢复重置服务尚未安装: vfsMaintenance.resetRebuildableIndex`。

**原根因（两段）**：
1. 用例靠 `chmodSync(slotB, 0o555)` 制造写失败；root 无视 0555（实测该目录仍可写 → `ROOT_WRITE_SUCCEEDED`），`restoreDbAtPath` 全部成功、`restoreErrors` 保持空。
2. `restoreErrors` 为空后流程进到 `prepareVfsIndexRestore`（`restore-commands.ts:564`）；`realFullManifest` 的 `included_components` 不含 `rebuildable-root:databases/lance/vfs`，于是走重置分支 → `resetRebuildableVfsIndex` 要求 `ctx.vfsMaintenance`（`backup-manager.ts:814`）。该服务只由 `vfs-repos` 插件提供，而 `createBackupHost` 只装 backup 插件 → 抛裸 `Error`，且前缀后仍不匹配正则。
3. CI 跑 non-root，第 1 步 EACCES 先发生即跳过重置分支 → CI 绿，只在 root 本机复现，故长期无人修。

**修法**：
- 去掉 `chmodSync`，改为在 `storageFactory` 包装 `storage.openFile`：当 `backupTo(destination)` 的目标落在 `slotB` 下时抛带 `errno=-13 / code=EACCES` 的错，`ioMessage` 归一为 `Permission denied (os error 13)`。UID 无关，root 与 CI 行为一致。
- 用例补 `await installVfsRestoreOwner(created.host)`（安装真实 `vfs-repos` 插件），保证万一进入 VFS 重置分支走真实实现而不是缺服务裸抛。
- 断言加 `expect(message).not.toContain('vfsMaintenance')`，防止回归成「被缺服务掩盖的假失败」。

**验证**：`host/plugins/backup/tests` → **56 文件 / 625 用例通过**（4 skipped），此前 1 红；本机 root 下 15/15 全绿；eslint 0；tsc 0。

## 15. 笔记工作区文件树看不到 PDF（已修）

**现象**：`Read & Note` 左侧树里只有笔记/思维导图，「PDF 教材」文件夹是空的；顶部 `Search files…` 搜 `smt` 显示 `0 matches`，而 Files 应用里 4 本 PDF 都在。

**病根**：`workspaceTreeModel.resourceType()` 的白名单只有 `note | mindmap`，`buildTree` / `getFolderMembership` / `filterWorkspaceResources` 一律把 `file` 丢掉——`folder_items` 里明明有 4 条 `item_type='file'` 的挂载记录。

**修法**：
- 新增 `TreeResourceType = 'note' | 'mindmap' | 'file'` 与 `treeResourceType()`（放在 `tree/types.ts`，避开 model↔flatten 循环依赖），树构建/归属/搜索建议都走它。
- **坑**：PDF 在后端 `fileToDstuNode` 里被转成 `textbook` 节点，只拉 `typeFilter='file'` 仍然空。`FILE_NODE_TYPES = ['file','textbook','image']`，树里统一映射成 `file` 叶子。
- `NotesWorkspaceApp.loadResources` 并行拉四条列表（note / mindmap / file / textbook，文件类失败降级为空，不拖垮整棵树）。
- `file` 是只读叶子：`kind='file'`、`canRename:false`；激活（单击/双击/右键「打开」/搜索命中/分屏）统一走 `openFilePreview()` 开文件预览窗，不占标签页。
- 右键菜单：`file` 只留「打开」，隐藏分屏/收藏/删除（`isDocument` + `canDelete` 判定）。

**真机验证**（2026-12-09，重建 web 后）：`Read & Note` 树里「PDF 教材」下稳定列出 01-tiku / 02-qi-pbga / 03-sanapala / smt.pdf 四个 `kind:'file'` 叶子；单击 `smt.pdf` 直接弹出预览窗（第 3 个 `.wb-window`，`smt.pdf / 460`），不再需要先切到 Files 应用。

**验证**：`flatten.test.ts` 6/6、`workspaceTreeModel.test.ts` 23/23、`NotesWorkspaceApp.test.tsx` 67/67（新增「点 smt.pdf → openFilePreview」用例）。

## 16. PDF 阅读器目录用自带书签，混入页眉噪声（已修）

**现象**：预览 `smt.pdf` 时左侧目录里出现「S M T 核心工艺解析与 案例分析（第4 版）」这种页眉行，章节层级也不稳；我们自己抽的干净 TOC（200 节点 / 16 个一级章）没被用上。

**病根**：`EnhancedPdfViewer` 只在 `pdf.getOutline()` 返回空时才回退到落库 `outline_json`。

**修法**：目录来源优先级反转——先取 `vfs_get_pdf_outline`（落库 v3 目录，TOC/排版抽取 + 已滤页眉），取不到才回退 PDF 自带书签；自带书签的页码解析仍走原 `dest` 逻辑。

**真机验证**（2026-12-09）：在 `smt.pdf` 预览窗打开「Document navigation」，侧栏首项即 `第 1 章 表面组装技术基础`，其后 `1.1 电子封装工程 / 1.2 表面组装技术 / …`，**没有** `S M T 核 心 工 艺 解 析 与 案 例 分 析（第 4 版）` 这类页眉噪声；点「第 2 章 工艺辅料」阅读器跳到 `Page 70 / 460`（印刷页 69 + 偏移 1），与落库页码一致。

**验证**：`pdfViewerOodRegressions.test.tsx` 12/12，新增用例构造「书签是页眉、落库目录是第 1 章」场景，断言渲染章节且页眉噪声不出现。
