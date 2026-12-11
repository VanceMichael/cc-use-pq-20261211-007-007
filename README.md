# 粮样离线收验台

收验员把本地仪器导出的检测帧录入指定账本，按样本追查原始帧和检测轮次。系统附带的政策值和样例均为合成演示数据，不是粮食收购质量标准。

## 开发和交接

冻结开发环境以 Node.js 22 和 npm 锁文件为准。使用 `npm test` 验证字节流、收验和凭证，`npm run build` 编译，`npm run demo` 看一次样本首检未过、复验合格的完整结果。

编译后入口为 `node dist/src/desk/cli.js`。运行命令支持：

- `fixture JSONL EXPORT BATCH` 从仪器事件逐行生成本地合成字节文件，标准输出是其交接声明。JSONL 中每行需含 meter、serial、lot、action，以及对应动作的字段。
- `ingest LEDGER EXPORT [DECLARATION]` 收验输出中的序号、结果和报错位置。带声明时完整比对原始长度和 SHA-256，并隔离未声明仪器。文件不完整时整次不入账。
- `list LEDGER` 列出样本和总数。用 `status LEDGER LOT`、`evidence LEDGER LOT`、`inspect LEDGER history LOT` 分别查当前状态、原始收验结论、历次检测和复验理由。
- `inspect LEDGER serial METER SERIAL` 查已收仪器记录，`inspect LEDGER compare LOT LOT` 比对两份样本，`inspect LEDGER boundary LOT MARGIN` 提取离政策边线以内指定范围的测项。
- `receipt LEDGER LOT` 导出当前合格凭证。用 `verify LEDGER RECEIPT` 查是否仍有效、已撤回、未入账或内容有变。凭证摘要用于完整性检查，不能替代数字签名。
- `adjudicate LEDGER REQUEST-JSON` 由复验主管确认一条旧拒收并发起一次重判。请求 JSON 含 requestId、meter、serial、digest（原始帧摘要）和 reason。同一 requestId 重复提交（含服务重开后）只产生一次具业务效力的决定。`inspect LEDGER adjudication REQUEST-ID` 回查该请求与最终决定。

## 仪器帧与收验规则

帧标记是 ASCII GLB1，后接单字节协议版本和动作号、网络序的四字节仪器号、四字节原始序号、四字节有效载荷长度，再接载荷和 CRC-32。校验范围从版本字节至载荷末尾。载荷前缀是一个 UTF-8 字节长度和样本编号。短字段、未知选项、错误 CRC、残尾和无帧字节各自报告。当前只接收版本 1。

动作号 1 开样，载荷在样本号后存品种枚举和四字节克重。动作号 2 测值，附两字节轮次、一字节指标、两字节测值基点。动作号 3 结论请求，附轮次。动作号 4 复验、5 撤回，附轮次和长度前缀的原因。品种顺序是 wheat、rice、maize。指标顺序是 moisture、foreignMatter、damaged。轮次从 1 起依次增加，所有事件须来自原开样仪器。三项齐全后才能作结论。只有未通过的已完成轮次可以申请复验。撤回后样本不得重新使用该编号。

相同仪器与序号重复出现时，完全相同的字节按第一次决定回报；内容不同时保留已有决定并报告冲突。传输损坏在字节层报错，无法形成有效检测记录。账本保存通过内容解码的决定及证据摘要，校验后重放可恢复状态。收验过程使用单写入排它锁和同目录原子替换。异常断电遗留的锁须由操作者确认其他进程退出后处理。

## 顺序延迟与确认重判

测值帧先到、同一仪器开样帧因交接延迟后到时，先到的帧仍按其首次结论记为拒收并稳定保留；不经确认的重复帧始终回报第一次决定，系统不会自动改判。复验主管可对确认仅为顺序问题的某一条旧拒收发起重判，请求必须指定原始证据（meter、serial 与该帧 digest），其余拒收决定不受影响。重判把原帧按当前样本状态重新套用同一套收验规则：若该项已有人为录入的替代测值，则不覆盖现有决定，回以 `already-measured` 等拒绝原因；后来出现的同项独立读数同样不能借重判请求覆盖，正常收验即被 `already-measured` 拒收。

每个重判请求带业务方给定的 requestId 作为幂等键：同一请求即使因服务重开而重复提交，也只产生一次具业务效力的决定，重复提交原样返回已存决定；requestId 改指其他证据会被拒绝。原拒收与确认重判后的实际效力分别留痕——序号记录保留首次拒收，重判决定（adopted 或 refused 及原因）另立一条，`evidence`、`inspect history` 与合格凭证的 `readjudicationTrail` 都能查到两个决定以及最终采用的证据。值班员可从当前报告用 requestId 回查原决定与实际采用的证据。

含交接声明的收验输出另列缺失与意外的开样、仪器号、序号间断和重复。间断仅指本文件观察到的首尾序号之间，不能证明仪器永久丢失了记录。工具适用于本地离线操作。

用 `handoff LEDGER MANIFEST [PREVIOUS_REPORT]` 核对收货批次。清单指定 name、lots 和 includeReceipts。输出逐项列出暂缓原因或可移交摘要，可选附凭证。提供过往报告时列出仍可交接、新增和应撤下的条目。复核依据当前账本和凭证证据。
